import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { approvalDirForRun, consumeApprovalOutcome, listPendingApprovals, readApprovalOutcome } from '../core/approvals.js';
import { assertSafeRunId } from '../core/paths.js';

interface TrackedCall {
  id: string | number;
  key: string;
  name: string;
  params: unknown;
  seen: Set<string>;
}

const POLL_MS = 300;
const OUTCOME_GRACE_MS = 3000;
const BROWSER_APPROVAL_TOOLS = new Set(['browser_navigation', 'browser_download']);
const READ_ONLY_CHROME_TOOLS = new Set([
  'list_pages',
  'select_page',
  'close_page',
  'list_console_messages',
  'get_console_message',
  'take_snapshot',
  'take_screenshot',
  'wait_for',
  'hover',
]);

function isBrowserApprovalTool(name: string): boolean {
  return BROWSER_APPROVAL_TOOLS.has(name);
}

function idKey(id: unknown): string {
  return JSON.stringify(id);
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildTextItem(text: string): { type: 'text'; text: string } {
  return { type: 'text', text };
}

function withApprovalNote(
  msg: Record<string, unknown>,
  note: string,
  position: 'prepend' | 'append',
): Record<string, unknown> {
  if (msg.error !== undefined) return msg;
  const result = msg.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { ...msg, result: { content: [buildTextItem(note)] } };
  }
  const obj = result as Record<string, unknown>;
  const content = Array.isArray(obj.content) ? [...obj.content] : [];
  if (position === 'prepend') content.unshift(buildTextItem(note));
  else content.push(buildTextItem(note));
  return { ...msg, result: { ...obj, content } };
}

function main(): void {
  const [, , childCommand, ...childArgs] = process.argv;
  if (!childCommand) {
    process.stderr.write('Usage: node chrome-mcp-gate.js <command> [...args]\n');
    process.exit(2);
  }

  const dataDir = (process.env.AGY_HUB_DATA_DIR || '').trim();
  const rawRunId = (process.env.AGY_HUB_RUN_ID || '').trim();
  const chromeInstructions = (process.env.AGY_HUB_CHROME_INSTRUCTIONS || '').trim();
  const disabledTools = new Set(
    (process.env.AGY_HUB_CHROME_DISABLED_TOOLS || '')
      .split(',')
      .map(name => name.trim())
      .filter(Boolean),
  );
  let runId = '';
  let approvalDir = '';
  let gateEnabled = false;
  if (dataDir && rawRunId) {
    try {
      runId = assertSafeRunId(rawRunId);
      approvalDir = approvalDirForRun(dataDir, runId);
      gateEnabled = true;
    } catch {
      gateEnabled = false;
    }
  }
  const proxyEnabled = gateEnabled || Boolean(chromeInstructions) || disabledTools.size > 0;

  const child = spawn(childCommand, childArgs, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: process.env,
    cwd: process.cwd(),
    windowsHide: true,
    shell: false,
  });

  let childExited = false;
  const inFlight = new Map<string, TrackedCall>();
  const pendingInitIds = new Set<string>();
  const pendingToolsListIds = new Set<string>();
  const internalPrefix = `agy-gate-${randomUUID()}-`;
  const internalCalls = new Map<string, (msg: Record<string, unknown>) => void>();
  let internalSeq = 0;
  let poller: NodeJS.Timeout | undefined;

  const writeParent = (line: string) => {
    if (!process.stdout.writableEnded) process.stdout.write(line + '\n');
  };

  const writeChild = (line: string) => {
    if (child.stdin && !child.stdin.writableEnded) child.stdin.write(line + '\n');
  };

  const pollPending = () => {
    if (!gateEnabled || !approvalDir || !existsSync(approvalDir)) return [];
    try {
      const pending = listPendingApprovals(dataDir, runId).filter(ap => isBrowserApprovalTool(ap.tool_name));
      for (const ap of pending) {
        for (const call of inFlight.values()) call.seen.add(ap.id);
      }
      return pending;
    } catch {
      return [];
    }
  };

  const syncPoller = () => {
    if (!gateEnabled) return;
    if (inFlight.size > 0 && !poller) {
      poller = setInterval(() => { pollPending(); }, POLL_MS);
      poller.unref();
    } else if (inFlight.size === 0 && poller) {
      clearInterval(poller);
      poller = undefined;
    }
  };

  const reissueCall = (call: TrackedCall): Promise<Record<string, unknown> | null> => {
    if (childExited || !child.stdin || child.stdin.writableEnded) return Promise.resolve(null);
    const internalId = internalPrefix + (++internalSeq);
    return new Promise(resolve => {
      const onExit = () => {
        internalCalls.delete(internalId);
        resolve(null);
      };
      internalCalls.set(internalId, msg => {
        child.off('exit', onExit);
        resolve(msg);
      });
      child.once('exit', onExit);
      writeChild(JSON.stringify({
        jsonrpc: '2.0',
        id: internalId,
        method: 'tools/call',
        params: call.params,
      }));
    });
  };

  const handleTrackedResponse = async (call: TrackedCall, msg: Record<string, unknown>) => {
    try {
      let pending = pollPending();
      if (pending.length === 0 && call.seen.size === 0) {
        inFlight.delete(call.key);
        syncPoller();
        writeParent(JSON.stringify(msg));
        return;
      }

      while (!childExited && pending.length > 0) {
        await delay(POLL_MS);
        pending = pollPending();
      }

      const deadline = Date.now() + OUTCOME_GRACE_MS;
      let unresolved = [...call.seen];
      while (!childExited && Date.now() < deadline && unresolved.length > 0) {
        unresolved = unresolved.filter((id) => {
          try { return !readApprovalOutcome(dataDir, runId, id); }
          catch { return false; }
        });
        if (unresolved.length > 0) await delay(100);
      }

      inFlight.delete(call.key);
      syncPoller();

      const outcomes = [...call.seen]
        .map(id => {
          try { return consumeApprovalOutcome(dataDir, runId, id); }
          catch { return undefined; }
        })
        .filter((o): o is NonNullable<typeof o> => Boolean(o));

      if (outcomes.length === 0) {
        writeParent(JSON.stringify(msg));
        return;
      }

      const targets = outcomes.map(o => o.command).filter(Boolean).join(', ') || 'restricted URL';
      const allAllowed = outcomes.every(o => o.outcome === 'allowed-once');
      if (!allAllowed) {
        writeParent(JSON.stringify({
          jsonrpc: '2.0',
          id: call.id,
          result: {
            content: [buildTextItem(
              `Browser access was not approved by the user (${targets}). Do not try to work around this restriction (no iframe/data:/document.write/local server tricks); explain to the user what you need or continue without it.`,
            )],
            isError: true,
          },
        }));
        return;
      }

      const note = `User approved browser access to ${targets}.`;
      const resultObj = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
        ? (msg.result as Record<string, unknown>)
        : undefined;
      const wasError = Boolean(msg.error) || Boolean(resultObj?.isError);
      if ((call.name === 'navigate_page' || call.name === 'new_page') && wasError) {
        const reissued = await reissueCall(call);
        if (reissued) {
          const response: Record<string, unknown> = { ...reissued, id: call.id };
          writeParent(JSON.stringify(
            response.error !== undefined ? response : withApprovalNote(response, note, 'prepend'),
          ));
          return;
        }
      }

      writeParent(JSON.stringify(withApprovalNote(msg, note, 'append')));
    } catch {
      inFlight.delete(call.key);
      syncPoller();
      writeParent(JSON.stringify(msg));
    }
  };

  if (child.stdout) {
    const childLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    childLines.on('line', line => {
      // Zero-parse fast-path avoids JSON.parse overhead on large read-only/screenshot MCP responses when nothing awaits tracking.
      if (!proxyEnabled || (
        pendingInitIds.size === 0
        && pendingToolsListIds.size === 0
        && internalCalls.size === 0
        && inFlight.size === 0
      )) {
        writeParent(line);
        return;
      }
      const msg = parseJsonObject(line);
      if (!msg || msg.id === undefined || msg.id === null || msg.method !== undefined) {
        writeParent(line);
        return;
      }
      if (gateEnabled && typeof msg.id === 'string' && internalCalls.has(msg.id)) {
        const resolve = internalCalls.get(msg.id)!;
        internalCalls.delete(msg.id);
        resolve(msg);
        return;
      }
      const key = idKey(msg.id);
      if (pendingInitIds.delete(key)) {
        if (msg.error === undefined && chromeInstructions) {
          const resultObj = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
            ? (msg.result as Record<string, unknown>)
            : {};
          const existing = typeof resultObj.instructions === 'string' ? resultObj.instructions.trim() : '';
          const combined = existing ? `${existing}\n\n${chromeInstructions}` : chromeInstructions;
          writeParent(JSON.stringify({ ...msg, result: { ...resultObj, instructions: combined } }));
          return;
        }
        writeParent(line);
        return;
      }
      if (pendingToolsListIds.delete(key)) {
        if (msg.error === undefined && disabledTools.size > 0) {
          const resultObj = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
            ? (msg.result as Record<string, unknown>)
            : null;
          if (resultObj && Array.isArray(resultObj.tools)) {
            const tools = resultObj.tools.filter((tool) => {
              const name = tool && typeof tool === 'object' && !Array.isArray(tool)
                ? String((tool as Record<string, unknown>).name || '')
                : '';
              return !disabledTools.has(name);
            });
            writeParent(JSON.stringify({ ...msg, result: { ...resultObj, tools } }));
            return;
          }
        }
        writeParent(line);
        return;
      }
      if (!gateEnabled) {
        writeParent(line);
        return;
      }
      const tracked = inFlight.get(key);
      if (!tracked) {
        writeParent(line);
        return;
      }
      void handleTrackedResponse(tracked, msg);
    });
  }

  const parentLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  parentLines.on('line', line => {
    if (proxyEnabled) {
      const msg = parseJsonObject(line);
      if (msg && msg.id !== undefined && msg.id !== null) {
        const key = idKey(msg.id);
        if (msg.method === 'initialize' && chromeInstructions) {
          pendingInitIds.add(key);
        } else if (msg.method === 'tools/list' && disabledTools.size > 0) {
          pendingToolsListIds.add(key);
        } else if (msg.method === 'tools/call') {
          const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {};
          const name = typeof params.name === 'string' ? params.name : '';
          if (disabledTools.has(name)) {
            writeParent(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [buildTextItem(
                  `Tool "${name}" is disabled for this run (unsupported by the selected model or policy).`,
                )],
                isError: true,
              },
            }));
            return;
          }
          if (gateEnabled && !READ_ONLY_CHROME_TOOLS.has(name)) {
            inFlight.set(key, {
              id: msg.id as string | number,
              key,
              name,
              params: msg.params,
              seen: new Set<string>(),
            });
            pollPending();
            syncPoller();
          }
        }
      }
    }
    writeChild(line);
  });
  parentLines.on('close', () => {
    child.stdin?.end();
  });

  const forwardSignal = (signal: NodeJS.Signals) => {
    if (!childExited) child.kill(signal);
  };
  process.on('SIGINT', forwardSignal);
  process.on('SIGTERM', forwardSignal);

  child.on('error', () => {
    childExited = true;
    if (poller) clearInterval(poller);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    childExited = true;
    if (poller) clearInterval(poller);
    process.exit(code ?? (signal ? 1 : 0));
  });
}

main();
