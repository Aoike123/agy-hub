import { win32 } from 'node:path';
import type {
  BackendId,
  ApprovalPolicy,
  StreamEvent,
  DshSessionMode,
  GatewayProfile,
  GatewayProtocol,
  ReasoningEffort,
  ReasoningSummary,
  SandboxMode,
  StreamImageRef,
  UsageTotals,
} from '../core/types.js';

export type { StreamImageRef } from '../core/types.js';

export function streamImageRef(path: string, source: NonNullable<StreamImageRef['source']>): StreamImageRef {
  return { path, name: win32.basename(path), source };
}

export function shortenPath(raw: string): string {
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  return parts.length <= 2 ? cleaned : parts.slice(-2).join('/');
}

export interface CanonicalEvent extends Pick<StreamEvent, 'images' | 'tool' | 'agent_id' | 'parent_agent_id' | 'agent_title' | 'browser_session_id' | 'approval_id'> {
  kind: 'step' | 'command' | 'command_output' | 'message' | 'reconnect' | 'warning' | 'error' | 'status' | 'approval_requested' | 'approval_decided';
  title?: string;
  text?: string;
  command?: string;
  exit_code?: number | null;
  duration_ms?: number;
  raw_type?: string;
  advance_phase?: boolean;
  is_final_message?: boolean;
}

export interface ParsedLineOutput {
  completed?: boolean;
  sessionId?: string;
  usage?: Partial<UsageTotals>;
  events: CanonicalEvent[];
  errors: string[];
  finalMessages: string[];
  finalOutput?: string;
}

export interface PreparedIsolation {
  browserEnabled?: boolean;
  subagentEnabled?: boolean;
  env: NodeJS.ProcessEnv;
  isolatedHomeDir: string;
  patchFilePath?: string;
  preferWindowsMxc?: boolean;
  secrets: string[];
}

export interface AdapterExecutionInput {
  approvalPolicy?: ApprovalPolicy;
  prompt: string;
  cd: string;
  bin: string;
  sandbox: SandboxMode;
  sessionId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  reasoningSummary: ReasoningSummary;
  skipGitRepoCheck: boolean;
  yolo: boolean;
  networkAccess?: boolean;
  image: string[];
  gateway: GatewayProfile;
  secret: string;
}

export interface AdapterStreamState {
  itemStartTimes: Map<string, number>;
  seenMessageIds: Set<string>;
}

export function createAdapterStreamState(): AdapterStreamState {
  return {
    itemStartTimes: new Map<string, number>(),
    seenMessageIds: new Set<string>(),
  };
}

export interface BackendAdapter {
  readonly id: BackendId;
  readonly supportedProtocols: ReadonlySet<GatewayProtocol>;

  prepareIsolation(options: {
    approvalPolicy?: ApprovalPolicy;
    browser?: boolean;
    subagent?: boolean;
    browserPath?: string;
    runId?: string;
    codexHomeOverride?: string;
    dataDir: string;
    gateway: GatewayProfile;
    secret: string;
    model: string;
    sandbox: SandboxMode;
    networkAccess?: boolean;
    reasoningEffort: ReasoningEffort;
    dshSessionMode?: DshSessionMode;
    baseEnv: NodeJS.ProcessEnv;
  }): PreparedIsolation;

  buildCommand(input: AdapterExecutionInput, prepared: PreparedIsolation): {
    args: string[];
    stdinText: string;
  };

  parseStreamLine(line: string, state: AdapterStreamState, isolatedHomeDir?: string): ParsedLineOutput;
}
