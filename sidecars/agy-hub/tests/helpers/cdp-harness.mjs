import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export async function launchChromeCdp({
  url,
  chromePath = findChrome(),
  lang = 'en-US',
  viewport = { width: 1080, height: 800 },
  initScript = '',
  startupTimeoutMs = 15000,
} = {}) {
  assert.ok(chromePath, 'Chrome executable not found');
  assert.ok(typeof globalThis.WebSocket === 'function', 'Node globalThis.WebSocket is required for CDP');

  const udDir = mkdtempSync(join(tmpdir(), 'agy-hub-cdp-'));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${udDir}`,
    `--lang=${lang}`,
    `--window-size=${viewport.width},${viewport.height}`,
    'about:blank',
  ];

  const child = spawn(chromePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let ws = null;

  try {
    const browserWsUrl = await new Promise((resolveWs, rejectWs) => {
      let stderr = '';
      const timer = setTimeout(() => {
        rejectWs(new Error(`Chrome CDP startup timeout after ${startupTimeoutMs}ms.\nstderr:\n${stderr}`));
      }, startupTimeoutMs);

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolveWs(m[1]);
        }
      });

      child.once('error', (err) => {
        clearTimeout(timer);
        rejectWs(err);
      });

      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectWs(new Error(`Chrome exited before DevTools ready (code=${code}): ${stderr}`));
      });
    });

    const u = new URL(browserWsUrl);
    const listResp = await fetch(`http://${u.host}/json/list`, { signal: AbortSignal.timeout(5000) });
    const targets = await listResp.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'No Chrome page target available');

    ws = new globalThis.WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('WebSocket connect timeout')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
      ws.addEventListener('error', (err) => { clearTimeout(timer); rej(err); }, { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    const runtimeExceptions = [];
    const consoleErrors = [];
    const networkFailures = [];
    let loadCounter = 0;

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        }
        return;
      }

      if (msg.method === 'Page.loadEventFired') {
        loadCounter += 1;
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails;
        runtimeExceptions.push(
          details?.exception?.description || details?.text || JSON.stringify(details || 'exception')
        );
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push(
          (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
        );
      } else if (msg.method === 'Network.loadingFailed' && !msg.params?.canceled) {
        networkFailures.push(msg.params?.errorText || 'loadingFailed');
      }
    });

    const cdp = (method, params = {}) => new Promise((res, rej) => {
      const id = ++msgId;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`CDP timeout calling ${method}`));
      }, 10000);
      pending.set(id, {
        resolve: (val) => { clearTimeout(timer); res(val); },
        reject: (err) => { clearTimeout(timer); rej(err); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Network.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const harnessInit = `
      (function () {
        window.__cdpPageErrors = [];
        window.__copiedTexts = [];
        window.__execCommandCopies = [];
        window.__forceClipboardReject = false;

        window.addEventListener('error', function (e) {
          window.__cdpPageErrors.push('window.error: ' + (e && e.message ? e.message : String(e)));
        });
        window.addEventListener('unhandledrejection', function (e) {
          window.__cdpPageErrors.push('unhandledrejection: ' + (e && e.reason ? (e.reason.message || String(e.reason)) : String(e)));
        });
        var origErr = console.error;
        console.error = function () {
          try {
            window.__cdpPageErrors.push(Array.from(arguments).map(String).join(' '));
          } catch (e) {}
          return origErr.apply(console, arguments);
        };

        try {
          var fakeClipboard = {
            writeText: function (text) {
              if (window.__forceClipboardReject) {
                return Promise.reject(new DOMException('Denied', 'NotAllowedError'));
              }
              window.__copiedTexts.push(String(text));
              return Promise.resolve();
            }
          };
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            get: function () { return fakeClipboard; }
          });
        } catch (e) {}

        var origExec = document.execCommand ? document.execCommand.bind(document) : null;
        document.execCommand = function (cmd) {
          if (String(cmd).toLowerCase() === 'copy') {
            var active = document.activeElement;
            var val = active && typeof active.value === 'string' ? active.value : '';
            window.__execCommandCopies.push(val);
            return true;
          }
          return origExec ? origExec.apply(document, arguments) : false;
        };

        ${initScript || ''}
      })();
    `;
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: harnessInit });

    const waitNextLoad = async (fn) => {
      const targetLoad = loadCounter + 1;
      await fn();
      const deadline = Date.now() + 10000;
      while (loadCounter < targetLoad) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for Page.loadEventFired');
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    await waitNextLoad(() => cdp('Page.navigate', { url }));

    async function evalJson(expression) {
      const res = await cdp('Runtime.evaluate', {
        expression: `(async () => (${expression}))()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const txt = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error';
        throw new Error(`Browser eval exception: ${txt}`);
      }
      return res.result?.value;
    }

    async function waitFor(predicateExpr, timeoutMs = 6000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const val = await evalJson(`Boolean(${predicateExpr})`);
        if (val) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${predicateExpr}`);
    }

    async function setViewport(width, height) {
      await cdp('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await evalJson('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    }

    async function reload() {
      await waitNextLoad(() => cdp('Page.reload', { ignoreCache: true }));
    }

    async function assertNoErrors() {
      const pageErrors = await evalJson('window.__cdpPageErrors || []');
      assert.deepEqual(runtimeExceptions, [], `Runtime exceptions: ${runtimeExceptions.join('; ')}`);
      assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
      assert.deepEqual(networkFailures, [], `Network failures: ${networkFailures.join('; ')}`);
      assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
    }

    async function close() {
      try {
        await Promise.race([
          cdp('Browser.close'),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      } catch {
        // Ignore close errors
      }
      try { ws?.close(); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolveExit) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            resolveExit();
          }, 1500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolveExit();
          });
          try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolveExit(); }
        });
      }
      try {
        rmSync(udDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Ignore cleanup failure
      }
    }

    return {
      cdp,
      evalJson,
      waitFor,
      setViewport,
      reload,
      assertNoErrors,
      close,
    };
  } catch (err) {
    try { ws?.close(); } catch { /* ignore */ }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    try { rmSync(udDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
    throw err;
  }
}
