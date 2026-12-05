import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildChromeMcpInstructions } from '../backends/chrome-mcp.js';
import { MCP_TOOL_DEFINITIONS } from '../mcp/server.js';
import { loadRuntimeConfig } from './config.js';
import { describeToolSurface, type ToolDescription } from './dsh-capabilities.js';
import { loadGatewaysStore, resolveRoute } from './gateways.js';
import { isDshImageModel } from './model-pool.js';
import { compileAgentsRoutingBlock, loadResponsibilities } from './responsibilities.js';
import type {
  BrowserPolicy,
  DshSessionMode,
  SandboxMode,
  SubagentPolicy,
} from './types.js';

export interface ContextBudgetSegment {
  id: 'rules' | 'mcp_tools' | 'native_tools' | 'subagent_tools' | 'browser_tools' | 'browser_instructions';
  tokens: number;
  chars?: number;
  count?: number;
  projection?: 'always_on' | 'on_demand' | 'mcp_initialize' | 'native_cli' | 'cordis_patch';
}

export interface ContextBudgetOnDemandItem {
  name: string;
  chars: number;
  tokens: number;
}

export interface EngineContextBudget {
  engine: 'antigravity' | 'codex' | 'dsh';
  injected_tokens: number;
  injected_chars: number;
  tool_surface_tokens?: number;
  exposed_tools_count: number;
  total_tools_count: number;
  stdin_injected_tokens: number;
  browser_enabled: boolean;
  subagent_enabled: boolean;
  model?: string;
  gateway_id?: string;
  mode?: string;
  projection_label: string;
  segments: ContextBudgetSegment[];
  on_demand_items?: ContextBudgetOnDemandItem[];
  tools?: ToolDescription[];
}

export interface ContextBudgetReport {
  generated_at: string;
  sandbox: SandboxMode;
  browser_policy: BrowserPolicy;
  subagent_policy: SubagentPolicy;
  antigravity: EngineContextBudget;
  codex: EngineContextBudget;
  dsh: EngineContextBudget;
}

// Avg schema weights based on live DSH Cordis / chrome-devtools-mcp 0.12.0 tool definitions.
const AVG_CHROME_TOOL_TOKENS = 135;
const AVG_CHROME_TOOL_CHARS = 510;
const AVG_DSH_NATIVE_TOOL_TOKENS = 145;
const AVG_DSH_NATIVE_TOOL_CHARS = 550;
const AVG_DSH_SUBAGENT_TOOL_TOKENS = 150;
const AVG_DSH_SUBAGENT_TOOL_CHARS = 570;
const PTC_RUN_CODE_TOKENS = 320;
const PTC_RUN_CODE_CHARS = 1200;

export function estimateTokens(text: string): number {
  const input = String(text || '');
  const len = input.length;
  if (len === 0) return 0;
  let cjkCount = 0;
  for (let i = 0; i < len; i += 1) {
    const code = input.charCodeAt(i);
    if (
      (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
    }
  }
  const otherCount = len - cjkCount;
  return Math.ceil(cjkCount / 1.5) + Math.ceil(otherCount / 3.8);
}

// Precomputed static MCP schemas overhead so repeated context-budget calls avoid JSON.stringify.
const MCP_TOOLS_JSON = JSON.stringify(MCP_TOOL_DEFINITIONS);
const MCP_TOOLS_JSON_CHARS = MCP_TOOLS_JSON.length;
const MCP_TOOLS_TOKENS = estimateTokens(MCP_TOOLS_JSON);

const MAX_CACHE_ENTRIES = 16;
const reportCache = new Map<string, { fingerprint: string; report: ContextBudgetReport }>();

function statStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0';
  }
}

function buildInputFingerprint(dataDir: string, pluginRoot: string, sandbox: SandboxMode): string {
  const parts = [
    statStamp(join(pluginRoot, 'rules', 'AGENTS.md')),
    statStamp(join(pluginRoot, 'skills', 'agy-hub', 'SKILL.md')),
    statStamp(join(pluginRoot, 'skills', 'agy-hub', 'references')),
    statStamp(join(dataDir, 'config.json')),
    statStamp(join(dataDir, 'gateways.json')),
    statStamp(join(dataDir, 'responsibilities.json')),
    statStamp(join(dataDir, 'gateway-models-cache.json')),
    process.env.AGY_HUB_BROWSER_POLICY || '',
    process.env.AGY_HUB_SUBAGENT_POLICY || '',
    process.env.AGY_HUB_DSH_BROWSER_ENABLED || '',
    process.env.AGY_HUB_DSH_SESSION_MODE || '',
    sandbox,
  ];
  return parts.join('|');
}

function readTextSafe(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

function resolveEnginePreviewTarget(
  backend: 'codex' | 'dsh',
  dataDir: string,
  config: ReturnType<typeof loadRuntimeConfig>,
  store: ReturnType<typeof loadGatewaysStore>,
): { gatewayId: string; model: string } {
  try {
    const route = resolveRoute({
      dataDir,
      config,
      requestedBackend: backend,
      requestedModel: config.default_backend === backend ? config.default_model : '',
    });
    return {
      gatewayId: route.gateway.id,
      model: (route.backend === config.default_backend && config.default_model)
        || route.gateway.default_model
        || route.gateway.models?.[0]
        || '',
    };
  } catch {
    const gw = store.gateways.find((g) => g.enabled && (
      g.preferred_backend === backend
      || (backend === 'codex' && g.protocol === 'native-oauth')
      || (backend === 'dsh' && g.protocol !== 'native-oauth')
    ));
    return {
      gatewayId: gw?.id || '',
      model: gw?.default_model || gw?.models?.[0] || '',
    };
  }
}

function resolveEffectiveBrowser(policy: BrowserPolicy, sandbox: SandboxMode): boolean {
  return sandbox !== 'read-only' && policy === 'always';
}

function resolveEffectiveSubagent(
  policy: SubagentPolicy,
  sandbox: SandboxMode,
  dshMode?: DshSessionMode,
): boolean {
  if (policy === 'off') return false;
  if (dshMode === 'compact') return false;
  if (policy === 'always') return true;
  return sandbox !== 'read-only';
}

export function computeContextBudget(opts: {
  dataDir: string;
  pluginRoot: string;
  sandbox?: SandboxMode;
}): ContextBudgetReport {
  const sandbox: SandboxMode = opts.sandbox === 'read-only' || opts.sandbox === 'danger-full-access'
    ? opts.sandbox
    : 'workspace-write';

  const cacheKey = `${opts.dataDir}|${opts.pluginRoot}|${sandbox}`;
  const fingerprint = buildInputFingerprint(opts.dataDir, opts.pluginRoot, sandbox);
  const cached = reportCache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.report;
  }

  const config = loadRuntimeConfig({ dataDir: opts.dataDir });
  const respConfig = loadResponsibilities(opts.dataDir);
  const store = loadGatewaysStore(opts.dataDir);
  const browserPolicy = config.browser_policy;
  const subagentPolicy = config.subagent_policy;

  // 1. Antigravity host context (always-on AGENTS.md + 5 MCP schemas vs on-demand SKILL/references)
  const agentsPath = join(opts.pluginRoot, 'rules', 'AGENTS.md');
  const agentsText = readTextSafe(agentsPath) || compileAgentsRoutingBlock(respConfig, {
    lang: config.prompt_lang,
  });
  const rulesTokens = estimateTokens(agentsText);

  const onDemandItems: ContextBudgetOnDemandItem[] = [];
  const skillText = readTextSafe(join(opts.pluginRoot, 'skills', 'agy-hub', 'SKILL.md'));
  if (skillText) {
    onDemandItems.push({
      name: 'skills/agy-hub/SKILL.md',
      chars: skillText.length,
      tokens: estimateTokens(skillText),
    });
  }
  const refDir = join(opts.pluginRoot, 'skills', 'agy-hub', 'references');
  if (existsSync(refDir)) {
    try {
      const refs = readdirSync(refDir).filter((f) => f.endsWith('.md')).sort();
      for (const file of refs) {
        const refText = readTextSafe(join(refDir, file));
        if (refText) {
          onDemandItems.push({
            name: `references/${file}`,
            chars: refText.length,
            tokens: estimateTokens(refText),
          });
        }
      }
    } catch {
      // skip unreadable references directory
    }
  }

  const antigravity: EngineContextBudget = {
    engine: 'antigravity',
    injected_tokens: rulesTokens + MCP_TOOLS_TOKENS,
    injected_chars: agentsText.length + MCP_TOOLS_JSON_CHARS,
    exposed_tools_count: MCP_TOOL_DEFINITIONS.length,
    total_tools_count: MCP_TOOL_DEFINITIONS.length,
    stdin_injected_tokens: 0,
    browser_enabled: false,
    subagent_enabled: true,
    mode: config.prompt_lang || 'zh',
    projection_label: 'AGENTS.md + MCP',
    segments: [
      { id: 'rules', tokens: rulesTokens, chars: agentsText.length, count: 1, projection: 'always_on' },
      { id: 'mcp_tools', tokens: MCP_TOOLS_TOKENS, chars: MCP_TOOLS_JSON_CHARS, count: MCP_TOOL_DEFINITIONS.length, projection: 'always_on' },
    ],
    on_demand_items: onDemandItems,
  };

  // 2. Codex context & tool exposure
  const codexTarget = resolveEnginePreviewTarget('codex', opts.dataDir, config, store);
  const codexBrowser = resolveEffectiveBrowser(browserPolicy, sandbox);
  const codexSubagent = resolveEffectiveSubagent(subagentPolicy, sandbox);
  const codexTools = describeToolSurface({
    backend: 'codex',
    dataDir: opts.dataDir,
    gatewayId: codexTarget.gatewayId,
    model: codexTarget.model,
    sandbox,
    browserEnabled: codexBrowser,
    subagentEnabled: codexSubagent,
  });
  const codexChromeAvail = codexTools.filter((t) => t.category === 'browser' && t.status === 'available').length;
  const codexBrowserInstructions = codexBrowser ? buildChromeMcpInstructions({ visionCapable: true }) : '';
  const codexBrowserToolTokens = codexChromeAvail * AVG_CHROME_TOOL_TOKENS;
  const codexBrowserToolChars = codexChromeAvail * AVG_CHROME_TOOL_CHARS;
  const codexInstrTokens = estimateTokens(codexBrowserInstructions);
  const codexExposedCount = codexTools.filter((t) => t.status === 'available').length;

  const codex: EngineContextBudget = {
    engine: 'codex',
    injected_tokens: codexBrowserToolTokens + codexInstrTokens,
    injected_chars: codexBrowserToolChars + codexBrowserInstructions.length,
    tool_surface_tokens: codexBrowserToolTokens + codexInstrTokens,
    exposed_tools_count: codexExposedCount,
    total_tools_count: codexTools.length,
    stdin_injected_tokens: 0,
    browser_enabled: codexBrowser,
    subagent_enabled: codexSubagent,
    model: codexTarget.model,
    gateway_id: codexTarget.gatewayId,
    mode: codexBrowser ? 'mcp_initialize + features=false' : 'features=false',
    projection_label: 'CLI -c features + MCP initialize',
    segments: [
      { id: 'native_tools', tokens: 0, chars: 0, count: codexTools.filter((t) => (t.category === 'shell' || t.category === 'filesystem') && t.status === 'available').length, projection: 'native_cli' },
      { id: 'subagent_tools', tokens: 0, chars: 0, count: codexSubagent ? 1 : 0, projection: 'native_cli' },
      { id: 'browser_tools', tokens: codexBrowserToolTokens, chars: codexBrowserToolChars, count: codexChromeAvail, projection: 'mcp_initialize' },
      { id: 'browser_instructions', tokens: codexInstrTokens, chars: codexBrowserInstructions.length, count: codexBrowser ? 1 : 0, projection: 'mcp_initialize' },
    ],
    tools: codexTools,
  };

  // 3. DSH context & tool exposure
  const dshTarget = resolveEnginePreviewTarget('dsh', opts.dataDir, config, store);
  const dshMode = config.dsh_session_mode || 'standard';
  const dshBrowser = resolveEffectiveBrowser(browserPolicy, sandbox);
  const dshSubagent = resolveEffectiveSubagent(subagentPolicy, sandbox, dshMode);
  const dshVision = isDshImageModel(opts.dataDir, dshTarget.gatewayId, dshTarget.model);
  const dshTools = describeToolSurface({
    backend: 'dsh',
    dataDir: opts.dataDir,
    gatewayId: dshTarget.gatewayId,
    model: dshTarget.model,
    sessionMode: dshMode,
    sandbox,
    browserEnabled: dshBrowser,
    subagentEnabled: dshSubagent,
    approvalPolicy: config.dsh_approval_policy,
  });

  const availNativeCount = dshTools.filter(
    (t) => t.status === 'available' && t.category !== 'subagent' && t.category !== 'browser' && t.tool !== 'run_code',
  ).length;
  const availSubagentCount = dshTools.filter((t) => t.status === 'available' && t.category === 'subagent').length;
  const availBrowserCount = dshTools.filter((t) => t.status === 'available' && t.category === 'browser').length;

  const isPtc = dshMode === 'ptc';
  const nativeSurfaceTokens = isPtc ? PTC_RUN_CODE_TOKENS : availNativeCount * AVG_DSH_NATIVE_TOOL_TOKENS;
  const nativeSurfaceChars = isPtc ? PTC_RUN_CODE_CHARS : availNativeCount * AVG_DSH_NATIVE_TOOL_CHARS;
  const subagentSurfaceTokens = isPtc ? 0 : availSubagentCount * AVG_DSH_SUBAGENT_TOOL_TOKENS;
  const subagentSurfaceChars = isPtc ? 0 : availSubagentCount * AVG_DSH_SUBAGENT_TOOL_CHARS;
  const dshBrowserToolTokens = isPtc ? 0 : availBrowserCount * AVG_CHROME_TOOL_TOKENS;
  const dshBrowserToolChars = isPtc ? 0 : availBrowserCount * AVG_CHROME_TOOL_CHARS;
  const dshBrowserInstructions = dshBrowser ? buildChromeMcpInstructions({ visionCapable: dshVision }) : '';
  const dshInstrTokens = estimateTokens(dshBrowserInstructions);
  const dshExposedCount = dshTools.filter((t) => t.status === 'available').length;

  const dsh: EngineContextBudget = {
    engine: 'dsh',
    injected_tokens: dshBrowserToolTokens + dshInstrTokens,
    injected_chars: dshBrowserToolChars + dshBrowserInstructions.length,
    tool_surface_tokens: nativeSurfaceTokens + subagentSurfaceTokens + dshBrowserToolTokens + dshInstrTokens,
    exposed_tools_count: dshExposedCount,
    total_tools_count: dshTools.length,
    stdin_injected_tokens: 0,
    browser_enabled: dshBrowser,
    subagent_enabled: dshSubagent,
    model: dshTarget.model,
    gateway_id: dshTarget.gatewayId,
    mode: dshMode,
    projection_label: 'Cordis Patch + MCP initialize',
    segments: [
      { id: 'native_tools', tokens: nativeSurfaceTokens, chars: nativeSurfaceChars, count: availNativeCount, projection: 'cordis_patch' },
      { id: 'subagent_tools', tokens: subagentSurfaceTokens, chars: subagentSurfaceChars, count: availSubagentCount, projection: 'cordis_patch' },
      { id: 'browser_tools', tokens: dshBrowserToolTokens, chars: dshBrowserToolChars, count: availBrowserCount, projection: 'mcp_initialize' },
      { id: 'browser_instructions', tokens: dshInstrTokens, chars: dshBrowserInstructions.length, count: dshBrowser ? 1 : 0, projection: 'mcp_initialize' },
    ],
    tools: dshTools,
  };

  const report: ContextBudgetReport = {
    generated_at: new Date().toISOString(),
    sandbox,
    browser_policy: browserPolicy,
    subagent_policy: subagentPolicy,
    antigravity,
    codex,
    dsh,
  };

  if (reportCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = reportCache.keys().next().value;
    if (oldestKey !== undefined) reportCache.delete(oldestKey);
  }
  reportCache.set(cacheKey, { fingerprint, report });
  return report;
}
