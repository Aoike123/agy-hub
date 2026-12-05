import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { consumeApprovalOutcome, listPendingApprovals, readApprovalOutcome } from '../core/approvals.js';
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
  let runId = '';
  let gateEnabled = false;
  if (dataDir && rawRunId) {
    try {
      runId = assertSafeRunId(rawRunId);
      gateEnabled = true;
    } catch {
      gateEnabled = false;
    }
  }

  const child = spawn(childCommand, childArgs, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: process.env,
    cwd: process.cwd(),
    windowsHide: true,
    shell: false,
  });

  let childExited = false;
  const inFlight = new Map<string, TrackedCall>();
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
    if (!gateEnabled) return [];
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
    const internalId = 'agy-gate-' + (++internalSeq);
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
      while (!childExited && Date.now() < deadline && [...call.seen].some(id => {
        try { return !readApprovalOutcome(dataDir, runId, id); }
        catch { return false; }
      })) {
        await delay(50);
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
      if (!gateEnabled) {
        writeParent(line);
        return;
      }
      const msg = parseJsonObject(line);
      if (!msg || msg.id === undefined || msg.id === null || msg.method !== undefined) {
        writeParent(line);
        return;
      }
      if (typeof msg.id === 'string' && internalCalls.has(msg.id)) {
        const resolve = internalCalls.get(msg.id)!;
        internalCalls.delete(msg.id);
        resolve(msg);
        return;
      }
      const key = idKey(msg.id);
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
    if (gateEnabled) {
      const msg = parseJsonObject(line);
      if (msg && msg.method === 'tools/call' && msg.id !== undefined && msg.id !== null) {
        const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const key = idKey(msg.id);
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
