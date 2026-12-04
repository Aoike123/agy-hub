import type {
  BackendId,
  DshSessionMode,
  GatewayProfile,
  GatewayProtocol,
  ReasoningEffort,
  ReasoningSummary,
  SandboxMode,
  UsageTotals,
} from '../core/types.js';

export interface CanonicalEvent {
  kind: 'step' | 'command' | 'command_output' | 'message' | 'reconnect' | 'warning' | 'error' | 'status';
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
  env: NodeJS.ProcessEnv;
  isolatedHomeDir: string;
  patchFilePath?: string;
  preferWindowsMxc?: boolean;
  secrets: string[];
}

export interface AdapterExecutionInput {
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
    codexHomeOverride?: string;
    dataDir: string;
    gateway: GatewayProfile;
    secret: string;
    model: string;
    sandbox: SandboxMode;
    reasoningEffort: ReasoningEffort;
    dshSessionMode?: DshSessionMode;
    baseEnv: NodeJS.ProcessEnv;
  }): PreparedIsolation;

  buildCommand(input: AdapterExecutionInput, prepared: PreparedIsolation): {
    args: string[];
    stdinText: string;
  };

  parseStreamLine(line: string, state: AdapterStreamState): ParsedLineOutput;
}
