import { createInterface } from 'node:readline';

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export type McpToolHandler = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

export interface McpServerOptions {
  name: string;
  version: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  onIdleAfterCall?: () => void;
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

export class StdioMcpServer {
  private readonly name: string;
  private readonly version: string;
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;
  private readonly onIdleAfterCall?: () => void;
  private readonly tools = new Map<string, { def: McpToolDefinition; handler: McpToolHandler }>();
  private readonly aliases = new Map<string, string>();
  private readonly inFlight = new Map<string | number, AbortController>();

  constructor(options: McpServerOptions) {
    this.name = options.name;
    this.version = options.version;
    this.stdin = options.stdin || process.stdin;
    this.stdout = options.stdout || process.stdout;
    this.onIdleAfterCall = options.onIdleAfterCall;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  registerTool(def: McpToolDefinition, handler: McpToolHandler): void {
    this.tools.set(def.name, { def, handler });
  }

  registerToolAlias(legacyName: string, targetName: string): void {
    if (legacyName && targetName && legacyName !== targetName) {
      this.aliases.set(legacyName, targetName);
    }
  }

  private send(msg: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(msg) + '\n');
  }

  private sendResult(id: string | number, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: string | number | null, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private async handleRequest(msg: Record<string, unknown>): Promise<void> {
    const id = msg.id as string | number | undefined;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

    if (id === undefined || id === null) {
      if (method === 'notifications/cancelled') {
        const reqId = params.requestId as string | number | undefined;
        if (reqId !== undefined && this.inFlight.has(reqId)) {
          this.inFlight.get(reqId)?.abort();
        }
      }
      return;
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-03-26';
      this.sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: this.name,
          version: this.version,
        },
      });
      return;
    }

    if (method === 'ping') {
      this.sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      this.sendResult(id, {
        tools: [...this.tools.values()].map((t) => t.def),
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const resolvedName = this.tools.has(toolName) ? toolName : (this.aliases.get(toolName) ?? toolName);
      const tool = this.tools.get(resolvedName);
      if (!tool) {
        this.sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      const rawArgs = params.arguments;
      const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs))
        ? (rawArgs as Record<string, unknown>)
        : {};

      const controller = new AbortController();
      this.inFlight.set(id, controller);
      try {
        const result = await tool.handler(args, controller.signal);
        const isError = result && typeof result.success === 'boolean' ? !result.success && result.status !== 'running' : false;
        this.sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errPayload = { success: false, error: message };
        this.sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(errPayload) }],
          structuredContent: errPayload,
          isError: true,
        });
      } finally {
        this.inFlight.delete(id);
        if (this.inFlight.size === 0) {
          this.onIdleAfterCall?.();
        }
      }
      return;
    }

    this.sendError(id, -32601, `Method not found: ${method}`);
  }

  async listen(): Promise<void> {
    const rl = createInterface({ input: this.stdin, crlfDelay: Infinity });
    const pendingTasks = new Set<Promise<void>>();

    await new Promise<void>((resolveListen) => {
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          const parsed = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          msg = parsed as Record<string, unknown>;
        } catch {
          this.sendError(null, -32700, 'Parse error');
          return;
        }
        const task = this.handleRequest(msg).catch((err) => {
          process.stderr.write(`[agy-hub-mcp] request error: ${(err as Error).message}\n`);
        });
        pendingTasks.add(task);
        task.finally(() => pendingTasks.delete(task));
      });

      rl.once('close', () => {
        Promise.allSettled([...pendingTasks]).then(() => resolveListen());
      });
    });
  }
}
