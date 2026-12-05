import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { evaluateBrowserNavigation, isBlockedBrowserDownload, isSameLoopbackPort, sanitizeBrowserLogText } from './browser-guardrails.js';
import type {
  BrowserActor, BrowserCursorState, BrowserGuardrailDecision, BrowserInputPayload, BrowserNavigatePayload,
  BrowserSessionController, BrowserSessionMode, BrowserStreamEventType, BrowserTabSnapshot,
} from './browser-types.js';
import { saveUploadedImage } from './media.js';

type Options = { dataDir: string; browserPath?: string; cdpEndpoint?: string; env?: NodeJS.ProcessEnv };
type Listener = Parameters<BrowserSessionController['subscribe']>[1];
type Frame = { id: string; parentId?: string; url: string };
type TargetInfo = { targetId: string; url?: string; title?: string; openerId?: string };
type DiscoveredTarget = TargetInfo & { type: string };
type CdpEvents = {
  'Target.targetCreated': { targetInfo: DiscoveredTarget };
  'Target.targetDestroyed': { targetId: string };
  'Target.detachedFromTarget': { sessionId: string };
  'Target.targetInfoChanged': { targetInfo: DiscoveredTarget };
  'Browser.downloadWillBegin': { frameId: string; guid: string; suggestedFilename: string; url: string };
  'Runtime.bindingCalled': { name: string; payload: string };
  'Page.frameNavigated': { frame: Frame };
  'Page.frameAttached': { frameId: string; parentFrameId: string };
  'Page.navigatedWithinDocument': { frameId: string; url: string };
  'Page.frameDetached': { frameId: string };
  'Page.frameStartedLoading': { frameId: string };
  'Page.frameStoppedLoading': { frameId: string };
  'Page.screencastFrame': { data: string; metadata: { deviceWidth: number; deviceHeight: number }; sessionId: number };
  'Fetch.requestPaused': {
    requestId: string; frameId: string; resourceType: string; request: { url: string; headers?: Record<string, string> };
    responseHeaders?: { name: string; value: string }[]; redirectedRequestId?: string;
  };
};
type CdpEvent = { [K in keyof CdpEvents]: { method: K; sessionId?: string; params: CdpEvents[K] } }[keyof CdpEvents];
const timeoutMs = 10_000;
const cursorBindingName = '__agyHubCursor';

// CDP evaluates this function in the page, so it must be self-contained.
function installCursorObserver() {
  try {
    const installed = Symbol.for('agyHub.cursorObserver');
    if (Object.hasOwn(window, installed)) return;
    Object.defineProperty(window, installed, { value: true });
    const page = window as typeof window & { __agyHubCursor(payload: string): void };
    let lastX: number | undefined;
    let lastY: number | undefined;

    function labelFor(target: Element | null) {
      if (!target) return '';
      const control = target.closest<HTMLElement>('button, a, [role="button"], [role="link"]');
      const label = target.getAttribute('aria-label')?.trim() || control?.getAttribute('aria-label')?.trim()
        || control?.innerText?.trim() || target.getAttribute('placeholder')?.trim() || target.getAttribute('title')?.trim()
        || target.getAttribute('alt')?.trim() || (target.id && '#' + target.id);
      return label.replace(/\s+/g, ' ').trim().slice(0, 28).trimEnd();
    }

    function listen(action: Exclude<BrowserCursorState['action'], 'thinking'>, events: string[], interval = 0) {
      let lastReport = -Infinity;
      function report(event: Event) {
        try {
          const now = performance.now();
          if (now - lastReport < interval) return;
          const node = event.composedPath()[0];
          const target = node instanceof Element ? node : null;
          if (action === 'type' && !target?.matches(':read-write')) return;
          let x = event instanceof MouseEvent ? event.clientX : lastX ?? innerWidth / 2;
          let y = event instanceof MouseEvent ? event.clientY : lastY ?? innerHeight / 2;
          if (target && (action === 'type' || (action === 'click' && x === 0 && y === 0))) {
            const rect = target.getBoundingClientRect();
            x = rect.left + rect.width / 2;
            y = rect.top + rect.height / 2;
          }
          lastX = x;
          lastY = y;
          lastReport = now;
          const label = action === 'click' || action === 'type' ? labelFor(target) : '';
          page.__agyHubCursor(JSON.stringify({ action, x, y, vw: innerWidth, vh: innerHeight, label }));
        } catch { /* A disappearing binding must not interrupt the page's event. */ }
      }
      for (const name of events) window.addEventListener(name, report, { capture: true, passive: true });
    }

    listen('click', ['pointerdown', 'mousedown', 'click']);
    listen('move', ['pointermove', 'mousemove'], 80);
    listen('type', ['focusin', 'input', 'keydown'], 120);
    listen('scroll', ['wheel', 'scroll'], 150);
  } catch { /* The document may be replaced during installation. */ }
}

const cursorObserverScript = `(${installCursorObserver.toString()})()`;

function message(error: unknown): string {
  return sanitizeBrowserLogText(error instanceof Error ? error.message : String(error));
}

// Flattened CDP sessions share a socket and command ID space. The outer sessionId
// routes events to a tab. Page.screencastFrame's inner sessionId identifies a frame ACK.
class Connection {
  private nextId = 0;
  private pending = new Map<number, (result?: unknown, error?: Error) => void>();
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  readonly socket: WebSocket;
  readonly browserUrl: string;

  constructor(endpoint: string, event: (event: CdpEvent) => void) {
    const url = new URL(endpoint);
    this.browserUrl = (url.protocol === 'wss:' ? 'https://' : 'http://') + url.host;
    const socket = this.socket = new WebSocket(endpoint);
    this.ready = new Promise((ok, fail) => {
      const timeout = setTimeout(() => socket.close(), timeoutMs);
      socket.addEventListener('open', () => { clearTimeout(timeout); ok(); }, { once: true });
      socket.addEventListener('close', () => { clearTimeout(timeout); fail(new Error('CDP connection closed.')); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timeout); fail(new Error('CDP connection failed.')); });
    });
    this.closed = new Promise(done => socket.addEventListener('close', () => {
      for (const finish of this.pending.values()) finish(undefined, new Error('CDP connection closed.'));
      done();
    }, { once: true }));
    socket.addEventListener('message', ({ data }) => {
      const packet = JSON.parse(String(data));
      if (packet.id !== undefined) {
        this.pending.get(packet.id)?.(packet.result, packet.error && new Error(message(packet.error.message)));
      } else if (packet.method) event(packet);
    });
  }

  send<T = void>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    return new Promise((ok, fail) => {
      if (this.socket.readyState !== WebSocket.OPEN) throw new Error('CDP connection is unavailable.');
      const id = ++this.nextId;
      const timer = setTimeout(() => finish(undefined, new Error(method + ' timed out.')), timeoutMs);
      const finish = (result?: unknown, error?: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) fail(error);
        else ok(result as T);
      };
      this.pending.set(id, finish);
      try { this.socket.send(JSON.stringify({ id, method, params, sessionId })); }
      catch (error) { finish(undefined, new Error(message(error))); }
    });
  }
}

function chromePath(env: NodeJS.ProcessEnv): string {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  if (process.platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
      if (!base) continue;
      const path = join(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (existsSync(path)) return path;
    }
    return 'chrome.exe';
  }
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync) ?? 'google-chrome';
}

interface Tab {
  state: BrowserTabSnapshot;
  cdpId: string;
  browser: BrowserInstance;
  connection: Connection;
  mainFrame: string;
  frameUrls: Map<string, string>;
  canGrantLoopback: boolean;
  navigationRevision: number;
  controlRevision: number;
  cursorHoldUntil: number;
  cursorIdleTimer?: NodeJS.Timeout;
  allowedOrigin?: string;
  listeners: Set<Listener>;
}

function clearCursorIdleTimer(tab: Tab) {
  clearTimeout(tab.cursorIdleTimer);
  tab.cursorIdleTimer = undefined;
}

function positiveDimension(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function cursorFrameSize(tab: Tab) {
  const frame = tab.state.latest_frame;
  return { width: positiveDimension(frame?.width, 1280), height: positiveDimension(frame?.height, 800) };
}

function frameCoordinate(position: number, viewport: unknown, extent: number) {
  const scaled = Math.round(position / positiveDimension(viewport, extent) * extent);
  return Math.max(0, Math.min(Math.ceil(extent) - 1, scaled));
}

type Profile = { dir: string; temporary: boolean };

class BrowserInstance {
  readonly attached = new Map<string, Tab>();
  readonly creating = new Map<string, Promise<BrowserTabSnapshot>>();
  readonly requestedTargets = new Set<Promise<{ targetId: string }>>();
  readonly discovered = new Map<string, Promise<void>>();
  readonly startupBlanks = new Set<string>();
  readonly ready: Promise<Connection>;
  startupCleanup?: Promise<void>;
  closing?: Promise<void>;
  private connection?: Connection;
  private process?: ChildProcess;
  private processClosed?: Promise<void>;

  constructor(private readonly options: Options, readonly key: string | undefined, readonly profile: Profile | undefined,
    onEvent: (browser: BrowserInstance, event: CdpEvent) => void) {
    this.ready = this.open(event => onEvent(this, event));
  }

  private async launch(profile: Profile): Promise<string> {
    await mkdir(profile.dir, { recursive: true });
    const env = this.options.env ?? process.env;
    const child = this.process = spawn(this.options.browserPath ?? chromePath(env), [
      '--headless=new', '--window-size=1280,800', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=' + profile.dir,
      '--no-first-run', '--no-default-browser-check', 'about:blank',
    ], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.processClosed = new Promise(done => child.once('close', () => done()));
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('Chrome startup timed out.')), timeoutMs);
      const lines = createInterface({ input: child.stderr! });
      lines.on('line', line => {
        const found = /^DevTools listening on (wss?:\/\/\S+)\s*$/.exec(line.trim());
        if (found) { clearTimeout(timer); ok(found[1]); }
      });
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('close', () => { clearTimeout(timer); fail(new Error('Chrome exited during startup.')); });
    });
  }

  private async open(onEvent: (event: CdpEvent) => void): Promise<Connection> {
    const endpoint = this.options.cdpEndpoint ?? await this.launch(this.profile!);
    const connection = this.connection = new Connection(endpoint, onEvent);
    await connection.ready;
    await connection.send('Target.setDiscoverTargets', { discover: true });
    await connection.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
    return connection;
  }

  async closeStartupPages(connection: Connection) {
    // A managed target can be announced before its createTarget reply, including
    // another concurrent anonymous tab on the same browser.
    const requests = await Promise.allSettled(this.requestedTargets);
    for (const result of requests) {
      if (result.status === 'fulfilled') this.startupBlanks.delete(result.value.targetId);
    }
    for (const tab of this.attached.values()) this.startupBlanks.delete(tab.state.target_id);
    await Promise.all([...this.startupBlanks].map(async targetId => {
      try { await connection.send('Target.closeTarget', { targetId }); }
      catch (error) { if (this.startupBlanks.has(targetId)) throw error; }
    }));
    this.startupBlanks.clear();
  }

  async stop() {
    const connection = this.connection;
    if (connection) {
      if (this.process) await connection.send('Browser.close').catch(() => {});
      connection.socket.close();
    }
    const child = this.process;
    if (child) {
      // Let Browser.close flush the profile. A stuck Chrome must also exit if
      // it never completes the WebSocket close handshake.
      const terminate = setTimeout(() => child.kill(), 500);
      const force = setTimeout(() => child.kill('SIGKILL'), 2000);
      try { await this.processClosed; } finally { clearTimeout(terminate); clearTimeout(force); }
    }
    if (this.profile?.temporary) await rm(this.profile.dir, { recursive: true, force: true, maxRetries: 5 });
    if (connection) await connection.ready.then(() => connection.closed, () => {});
  }
}

export class BrowserSessionManager implements BrowserSessionController {
  private readonly tabs = new Map<string, Tab>();
  private readonly browsers = new Map<string | undefined, BrowserInstance>();
  private closing?: Promise<void>;

  constructor(private readonly options: Options) {}

  private browserKey(runId?: string) { return this.options.cdpEndpoint === undefined ? runId : undefined; }

  private browserFor(runId?: string) {
    const key = this.browserKey(runId);
    const existing = this.browsers.get(key);
    if (existing) return existing;
    let profile: Profile | undefined;
    if (this.options.cdpEndpoint === undefined) {
      const persistent = resolve(this.options.dataDir, 'browser-profile');
      if ([...this.browsers.values()].some(browser => browser.profile?.dir === persistent)) {
        const safeRunId = runId?.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'anonymous';
        profile = { dir: resolve(this.options.dataDir, 'browser-profiles', safeRunId + '-' + randomUUID()), temporary: true };
      } else {
        profile = { dir: persistent, temporary: false };
      }
    }
    const browser = new BrowserInstance(this.options, key, profile, (source, event) => this.onEvent(source, event));
    this.browsers.set(key, browser);
    const disconnected = () => this.closeBrowser(browser);
    void browser.ready.then(connection => connection.closed).then(disconnected, disconnected).catch(() => {});
    return browser;
  }

  async getBrowserUrl(runId?: string): Promise<string | null> {
    if (this.closing) return null;
    const browser = this.browserFor(runId);
    if (browser.closing) { await browser.closing; return this.getBrowserUrl(runId); }
    try { return (await browser.ready).browserUrl; }
    catch { await this.closeBrowser(browser); return null; }
  }

  listSessions() { return Array.from(this.tabs.values(), tab => structuredClone(tab.state)); }
  getSession(id: string) {
    const tab = this.tabs.get(id);
    return tab && structuredClone(tab.state);
  }

  async ensureTab(options: { runId?: string; url?: string }): Promise<BrowserTabSnapshot> {
    if (this.closing) throw new Error('Browser is closing.');
    const browser = this.browserFor(options.runId);
    if (browser.closing) { await browser.closing; return this.ensureTab(options); }
    const key = options.runId ?? randomUUID();
    const pending = browser.creating.get(key);
    if (pending) return structuredClone(await pending);
    const existing = options.runId !== undefined && [...this.tabs.values()].find(tab => tab.state.run_id === options.runId);
    if (existing) return structuredClone(existing.state);
    const work = this.createTab(browser, options).finally(() => browser.creating.delete(key));
    browser.creating.set(key, work);
    try { return await work; } catch (error) {
      if (browser.profile && !browser.attached.size && !browser.creating.size) await this.closeBrowser(browser);
      throw error;
    }
  }

  private async createTab(browser: BrowserInstance, { runId, url }: { runId?: string; url?: string }) {
    const connection = await browser.ready;
    const request = connection.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank', newWindow: true, background: false, width: 1280, height: 800,
    });
    browser.requestedTargets.add(request);
    let tab: Tab;
    try {
      const target = await request;
      tab = await this.attachTab(browser, connection, target, runId);
    } finally { browser.requestedTargets.delete(request); }
    try {
      if (browser.profile) await (browser.startupCleanup ??= browser.closeStartupPages(connection));
      if (url && url !== 'about:blank') {
        const result = await this.navigate(tab.state.session_id, { action: 'goto', url });
        if (!result.ok && result.decision?.action !== 'sign_in_handoff') throw new Error(result.error);
      }
      return structuredClone(tab.state);
    } catch (error) {
      await this.closeTab(tab);
      throw error;
    }
  }

  private async attachTab(browser: BrowserInstance, connection: Connection, info: TargetInfo, runId?: string, canGrantLoopback = true) {
    const { targetId } = info;
    const url = info.url || 'about:blank';
    let tab: Tab | undefined;
    try {
      const { sessionId } = await connection.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      tab = {
        cdpId: sessionId, browser, connection, mainFrame: targetId, frameUrls: new Map(), listeners: new Set(),
        canGrantLoopback: canGrantLoopback && !info.openerId && url === 'about:blank',
        navigationRevision: 0, controlRevision: 0, cursorHoldUntil: 0,
        state: { session_id: randomUUID(), target_id: targetId, run_id: runId, url, title: sanitizeBrowserLogText(info.title || ''),
          mode: 'agent', updated_at: new Date().toISOString() },
      };
      browser.attached.set(sessionId, tab);
      this.tabs.set(tab.state.session_id, tab);
      if (url !== 'about:blank') {
        const decision = this.check(tab, url);
        if (!decision.allowed && decision.action !== 'sign_in_handoff') throw new Error(decision.reason);
      }
      await connection.send('Fetch.enable', { patterns: [
        { urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' },
      ] }, sessionId);
      await connection.send('Page.enable', {}, sessionId);
      await connection.send('Network.enable', {}, sessionId);
      await connection.send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
      await connection.send('Runtime.enable', {}, sessionId);
      await connection.send('Runtime.addBinding', { name: cursorBindingName }, sessionId);
      await connection.send('Page.addScriptToEvaluateOnNewDocument', { source: cursorObserverScript }, sessionId);
      try { await connection.send('Runtime.evaluate', { expression: cursorObserverScript }, sessionId); }
      catch { /* A navigation during setup will run the registered new-document script. */ }
      await connection.send('Page.startScreencast', { format: 'jpeg', quality: 75 }, sessionId);
      if (!browser.attached.has(sessionId)) throw new Error('Browser target closed during setup.');
      return tab;
    } catch (error) {
      await connection.send('Target.closeTarget', { targetId }).catch(() => {});
      if (tab) this.forget(tab);
      throw error;
    }
  }

  private async trackPage(owner: Tab, info: TargetInfo) {
    const browser = owner.browser;
    const ownerId = owner.state.session_id;
    // CDP may announce our own target before createTarget replies with its ID.
    if (browser.requestedTargets.size) {
      const requested = await Promise.allSettled(browser.requestedTargets);
      if (requested.some(result => result.status === 'fulfilled' && result.value.targetId === info.targetId)) return;
    }
    if (browser.closing || this.tabs.get(ownerId) !== owner
      || [...browser.attached.values()].some(tab => tab.state.target_id === info.targetId)) return;
    const tab = await this.attachTab(browser, owner.connection, info, owner.state.run_id, owner.canGrantLoopback);
    if (!this.tabs.has(owner.state.session_id)) { await this.closeTab(tab); return; }
    if (this.tabs.get(ownerId) !== owner || owner.state.url !== 'about:blank' || owner.state.mode !== 'agent') return;
    // Keep the published session and its SSE subscribers on the page the agent opened.
    [tab.state.session_id, owner.state.session_id] = [owner.state.session_id, tab.state.session_id];
    [tab.listeners, owner.listeners] = [owner.listeners, tab.listeners];
    this.tabs.set(tab.state.session_id, tab);
    this.tabs.set(owner.state.session_id, owner);
    this.emit(tab, 'state');
    if (tab.state.latest_frame) this.emit(tab, 'frame', tab.state.latest_frame);
  }

  private onTarget(browser: BrowserInstance, info: DiscoveredTarget, created: boolean) {
    if (info.type !== 'page' || info.url !== 'about:blank') browser.startupBlanks.delete(info.targetId);
    else if (browser.profile && !browser.startupCleanup) browser.startupBlanks.add(info.targetId);

    const tabs = [...this.tabs.values()].filter(tab => tab.browser === browser);
    const tab = tabs.find(tab => tab.state.target_id === info.targetId);
    if (tab) {
      if (!created && info.title !== undefined && tab.state.title !== info.title) {
        tab.state.title = sanitizeBrowserLogText(info.title);
        this.emit(tab, 'state');
      }
      return;
    }
    if (info.type !== 'page' || browser.closing || browser.discovered.has(info.targetId)) return;
    if (!created && (!info.url || info.url === 'about:blank')) return;

    const owners = tabs.filter(({ state }) => {
      if (state.url !== 'about:blank' || state.mode !== 'agent') return false;
      if (info.openerId && info.openerId !== state.target_id) return false;
      if (state.run_id !== undefined) return !browser.creating.has(state.run_id);
      return !browser.creating.size && (!created || browser.profile !== undefined);
    });
    const owner = owners[0];
    if (!owner || owners.some(tab => tab.state.run_id !== owner.state.run_id)) return;
    if (owners.length > 1 && (!created || owner.state.run_id === undefined)) return;
    const work = this.trackPage(owner, info).catch(() => {}).finally(() => browser.discovered.delete(info.targetId));
    browser.discovered.set(info.targetId, work);
  }

  subscribe(id: string, listener: Listener) {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error('Unknown browser session.');
    const listeners = tab.listeners;
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  private emit(tab: Tab, type: BrowserStreamEventType, data: unknown = tab.state) {
    tab.state.updated_at = new Date().toISOString();
    for (const listener of tab.listeners) {
      try { listener({ type, data: structuredClone(data) }); } catch { /* Other subscribers still receive the event. */ }
    }
  }

  private forget(tab: Tab) {
    clearCursorIdleTimer(tab);
    tab.browser.attached.delete(tab.cdpId);
    if (!this.tabs.delete(tab.state.session_id)) return;
    delete tab.state.latest_frame;
    this.emit(tab, 'closed');
    tab.listeners.clear();
  }

  private setMode(id: string, mode: BrowserSessionMode, reason?: string) {
    const tab = this.tabs.get(id);
    if (!tab) return { ok: false, error: 'Unknown browser session.' };
    ++tab.controlRevision;
    if (mode !== 'agent') {
      clearCursorIdleTimer(tab);
      tab.cursorHoldUntil = 0;
    }
    tab.state.mode = mode;
    if (reason) tab.state.handoff_reason = sanitizeBrowserLogText(reason);
    else delete tab.state.handoff_reason;
    this.emit(tab, mode === 'paused_handoff' ? 'handoff' : 'state');
    return { ok: true, session: structuredClone(tab.state) };
  }

  async takeOver(id: string) { return this.setMode(id, 'human_takeover'); }
  async resumeAgent(id: string) {
    const tab = this.tabs.get(id);
    if (tab) {
      const decision = evaluateBrowserNavigation(tab.state.url);
      if (decision.action === 'sign_in_handoff') {
        return { ...this.setMode(id, 'paused_handoff', decision.reason), ok: false, error: decision.reason };
      }
    }
    return this.setMode(id, 'agent');
  }
  async pauseForHandoff(id: string, reason: string) { return this.setMode(id, 'paused_handoff', reason); }

  private controlError(tab: Tab | undefined, actor: BrowserActor) {
    if (!tab || !this.tabs.has(tab.state.session_id) || this.closing) return 'Browser session is unavailable.';
    if (actor === 'human' && tab.state.mode !== 'human_takeover') return 'Take over the tab before sending human input.';
    if (actor !== 'human' && (actor !== 'agent' || tab.state.mode !== 'agent')) return 'Agent control is paused: ' + tab.state.mode;
  }

  updateCursor(id: string, cursor: Omit<BrowserCursorState, 'ts'> & { ts?: string }) {
    const tab = this.tabs.get(id);
    const error = this.controlError(tab, 'agent');
    if (!tab || error) return { ok: false, error };
    clearCursorIdleTimer(tab);
    if (cursor.action !== 'thinking') {
      const timer = setTimeout(() => {
        const last = tab.state.cursor;
        if (tab.cursorIdleTimer === timer && tab.state.mode === 'agent' && last) {
          this.updateCursor(tab.state.session_id, { x: last.x, y: last.y, action: 'thinking', thinking: true, label: '' });
        }
      }, 2200);
      tab.cursorIdleTimer = timer.unref();
    }
    const now = Date.now();
    if (cursor.action === 'move' && now < tab.cursorHoldUntil) return { ok: true };
    tab.cursorHoldUntil = cursor.action === 'click' || cursor.action === 'type' ? now + 600 : 0;
    const label = sanitizeBrowserLogText(cursor.label).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 28).trimEnd();
    tab.state.cursor = { ...cursor, label, ts: cursor.ts ?? new Date(now).toISOString() };
    this.emit(tab, 'cursor', tab.state.cursor);
    return { ok: true };
  }

  private handleCursorBinding(tab: Tab, { name, payload }: CdpEvents['Runtime.bindingCalled']) {
    if (name !== cursorBindingName || tab.state.mode !== 'agent') return;
    let parsed: unknown;
    try { parsed = JSON.parse(payload); } catch { return; }
    if (!parsed || typeof parsed !== 'object') return;
    const { action, x, y, vw, vh, label } = parsed as Record<string, unknown>;
    if (action !== 'click' && action !== 'move' && action !== 'type' && action !== 'scroll') return;
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return;
    const { width, height } = cursorFrameSize(tab);
    this.updateCursor(tab.state.session_id, { action, x: frameCoordinate(x, vw, width), y: frameCoordinate(y, vh, height),
      label: typeof label === 'string' ? label : '', thinking: false });
  }

  async dispatchInput(id: string, payload: BrowserInputPayload, actor: BrowserActor = 'agent') {
    const tab = this.tabs.get(id);
    const error = this.controlError(tab, actor);
    if (!tab || error) return { ok: false, error };
    const { type, x = 0, y = 0, button, clickCount, deltaX, deltaY, key, code, text, modifiers } = payload;
    const mouseTypes = { mouseMove: 'mouseMoved', mouseDown: 'mousePressed', mouseUp: 'mouseReleased', mouseWheel: 'mouseWheel' } as const;
    try {
      if (type === 'char' || type === 'keyUp' || type === 'keyDown') {
        await tab.connection.send('Input.dispatchKeyEvent', { type, key, code, text, modifiers }, tab.cdpId);
      } else {
        const click = type === 'mouseDown' || type === 'mouseUp';
        await tab.connection.send('Input.dispatchMouseEvent', { type: mouseTypes[type], x, y, modifiers,
          button: button ?? (click ? 'left' : 'none'), clickCount: clickCount ?? (click ? 1 : 0),
          deltaX: deltaX ?? 0, deltaY: deltaY ?? 0 }, tab.cdpId);
      }
      return { ok: true };
    } catch (error) { return { ok: false, error: message(error) }; }
  }

  private check(tab: Tab, url: string, allowedOrigin?: string): BrowserGuardrailDecision {
    const decision = evaluateBrowserNavigation(url, { allowedOrigin });
    if (decision.action === 'sign_in_handoff') {
      if (tab.state.mode === 'human_takeover') return { allowed: true, action: 'allow' };
      this.setMode(tab.state.session_id, 'paused_handoff', decision.reason);
    }
    return decision;
  }

  async navigate(id: string, payload: BrowserNavigatePayload, actor: BrowserActor = 'agent') {
    const tab = this.tabs.get(id);
    const error = this.controlError(tab, actor);
    if (!tab || error) return { ok: false, error };
    const send = tab.connection.send.bind(tab.connection);
    try {
      let url = payload.action === 'goto' ? payload.url ?? '' : tab.state.url;
      let entryId: number | undefined;
      if (payload.action === 'back' || payload.action === 'forward') {
        const controlRevision = tab.controlRevision;
        const history = await send<{ currentIndex: number; entries: { id: number; url: string }[] }>('Page.getNavigationHistory', {}, tab.cdpId);
        const entry = history.entries[history.currentIndex + (payload.action === 'back' ? -1 : 1)];
        if (!entry) return { ok: false, error: 'No browser history entry in that direction.' };
        url = entry.url;
        entryId = entry.id;
        const changed = this.controlError(tab, actor);
        if (changed) return { ok: false, error: changed };
        if (controlRevision !== tab.controlRevision) return { ok: false, error: 'Browser control changed during navigation.' };
      }
      // Only an explicit first address can grant a local port. Redirects never create a grant.
      const origin = tab.canGrantLoopback && payload.action === 'goto' ? url : tab.allowedOrigin;
      const decision: BrowserGuardrailDecision = url === 'about:blank' && payload.action !== 'goto'
        ? { allowed: true, action: 'allow' } : this.check(tab, url, origin);
      if (!decision.allowed) return { ok: false, decision, error: decision.reason, session: structuredClone(tab.state) };
      tab.allowedOrigin = origin && isSameLoopbackPort(url, origin) ? origin : undefined;
      tab.canGrantLoopback = false;
      const revision = ++tab.navigationRevision;
      if (entryId !== undefined) await send('Page.navigateToHistoryEntry', { entryId }, tab.cdpId);
      else if (payload.action === 'reload') await send('Page.reload', {}, tab.cdpId);
      else {
        const result = await send<{ errorText?: string }>('Page.navigate', { url }, tab.cdpId);
        if (result.errorText) return { ok: false, error: message(result.errorText) };
      }
      if (revision === tab.navigationRevision) {
        tab.state.url = url;
        this.emit(tab, 'state');
      }
      return { ok: true, decision, session: structuredClone(tab.state) };
    } catch (error) { return { ok: false, error: message(error) }; }
  }

  async captureScreenshot(id: string) {
    const tab = this.tabs.get(id);
    if (!tab || this.closing) return { ok: false, error: 'Browser session is unavailable.' };
    try {
      const { data } = await tab.connection.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, tab.cdpId);
      return saveUploadedImage(this.options.dataDir, { base64: data, name: 'screenshot.png' });
    } catch (error) { return { ok: false, error: message(error) }; }
  }

  private handleRequest(tab: Tab, request: CdpEvents['Fetch.requestPaused']) {
    const { requestId, frameId, resourceType, responseHeaders } = request;
    const url = request.request.url;
    const frameUrl = tab.frameUrls.get(frameId);
    const localOrigin = tab.allowedOrigin ?? '';
    const frameIsLocal = isSameLoopbackPort(frameUrl ?? '', localOrigin)
      || (frameId === tab.mainFrame && (!frameUrl || frameUrl === 'about:blank'));
    const externalInitiator = Object.entries(request.request.headers ?? {}).some(([key, value]) =>
      /^(origin|referer)$/i.test(key) && !isSameLoopbackPort(value, localOrigin));
    let origin = frameIsLocal && !externalInitiator ? tab.allowedOrigin : undefined;
    if (resourceType === 'Document' && !responseHeaders && !request.redirectedRequestId && frameId === tab.mainFrame
      && tab.canGrantLoopback && !externalInitiator && isSameLoopbackPort(url, url)) origin = url;
    const decision = this.check(tab, url, origin);
    const disposition = responseHeaders?.find(header => header.name.toLowerCase() === 'content-disposition')?.value ?? '';
    const filenames = [...disposition.matchAll(/(?:^|;)\s*filename\*?\s*=\s*(?:"([^"]*)"|([^;]*))/gi)];
    const contentType = responseHeaders?.find(header => header.name.toLowerCase() === 'content-type')?.value;
    const isDownload = /^attachment\b/i.test(disposition) || /^application\/octet-stream\b/i.test(contentType ?? '');
    const blockedDownload = filenames.some(match => isBlockedBrowserDownload(match[1] ?? match[2]))
      || (isDownload && isBlockedBrowserDownload(url));
    if (resourceType === 'Document' && decision.allowed && !responseHeaders) {
      tab.frameUrls.set(frameId, url);
      if (frameId === tab.mainFrame) {
        tab.canGrantLoopback = false;
        tab.allowedOrigin = origin && isSameLoopbackPort(url, origin) ? origin : undefined;
      }
    }
    return decision.allowed && !blockedDownload
      ? tab.connection.send('Fetch.continueRequest', { requestId }, tab.cdpId)
      : tab.connection.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, tab.cdpId);
  }

  private onEvent(browser: BrowserInstance, event: CdpEvent) {
    if (event.method === 'Target.targetDestroyed') {
      browser.startupBlanks.delete(event.params.targetId);
      return;
    }
    if (event.method === 'Target.targetCreated' || event.method === 'Target.targetInfoChanged') {
      this.onTarget(browser, event.params.targetInfo, event.method === 'Target.targetCreated');
      return;
    }
    if (event.method === 'Browser.downloadWillBegin') {
      const { frameId, guid, suggestedFilename, url } = event.params;
      const tab = [...browser.attached.values()].find(tab => tab.mainFrame === frameId || tab.frameUrls.has(frameId));
      if (tab && (isBlockedBrowserDownload(suggestedFilename) || isBlockedBrowserDownload(url))) {
        void tab.connection.send('Browser.cancelDownload', { guid }).catch(() => {});
      }
      return;
    }
    if (event.method === 'Target.detachedFromTarget') {
      const detached = browser.attached.get(event.params.sessionId);
      if (detached) this.forget(detached);
      return;
    }
    const tab = event.sessionId && browser.attached.get(event.sessionId);
    if (!tab) return;
    switch (event.method) {
      case 'Runtime.bindingCalled':
        this.handleCursorBinding(tab, event.params);
        break;
      case 'Fetch.requestPaused':
        void this.handleRequest(tab, event.params).catch(() => {
          void tab.connection.send('Target.closeTarget', { targetId: tab.state.target_id }).catch(() => {});
        });
        break;
      case 'Page.frameNavigated': {
        const { id, parentId, url } = event.params.frame;
        if (!parentId || url !== 'about:blank') tab.frameUrls.set(id, url);
        if (!parentId) {
          ++tab.navigationRevision;
          if (url !== 'about:blank') tab.canGrantLoopback = false;
          tab.mainFrame = id;
          tab.state.url = url;
          if (!isSameLoopbackPort(url, tab.allowedOrigin ?? '')) tab.allowedOrigin = undefined;
          this.emit(tab, 'state');
        }
        break;
      }
      case 'Page.frameAttached':
        tab.frameUrls.set(event.params.frameId, tab.frameUrls.get(event.params.parentFrameId) ?? '');
        break;
      case 'Page.frameDetached': tab.frameUrls.delete(event.params.frameId); break;
      case 'Page.navigatedWithinDocument':
        tab.frameUrls.set(event.params.frameId, event.params.url);
        if (event.params.frameId === tab.mainFrame) { tab.state.url = event.params.url; this.emit(tab, 'state'); }
        break;
      case 'Page.frameStartedLoading':
      case 'Page.frameStoppedLoading':
        if (event.params.frameId === tab.mainFrame) {
          tab.state.loading = event.method === 'Page.frameStartedLoading';
          this.emit(tab, 'state');
          if (!tab.state.loading && tab.state.url !== 'about:blank' && tab.state.mode === 'agent' && !tab.state.cursor) {
            const { width, height } = cursorFrameSize(tab);
            this.updateCursor(tab.state.session_id, { x: Math.round(width * 0.5), y: Math.round(height * 0.36),
              action: 'thinking', thinking: true, label: '' });
          }
        }
        break;
      case 'Page.screencastFrame': {
        const { data, metadata, sessionId } = event.params;
        void tab.connection.send('Page.screencastFrameAck', { sessionId }, tab.cdpId).catch(() => {});
        tab.state.latest_frame = { data_base64: data, mime: 'image/jpeg', width: metadata.deviceWidth,
          height: metadata.deviceHeight, ts: new Date().toISOString() };
        this.emit(tab, 'frame', tab.state.latest_frame);
        break;
      }
    }
  }

  closeAll(): Promise<void> {
    return this.closing ??= Promise.all([...this.browsers.values()].map(browser => this.closeBrowser(browser)))
      .then(() => {}).finally(() => { this.closing = undefined; });
  }

  private async closeTab(tab: Tab) {
    this.forget(tab);
    await tab.connection.send('Target.closeTarget', { targetId: tab.state.target_id }).catch(() => {});
  }

  async closeRunSessions(runId: string): Promise<void> {
    const browser = this.browsers.get(this.browserKey(runId));
    if (!browser) return;
    // Every tab and pending creation on an owned instance belongs to this run.
    if (browser.profile || browser.closing) return this.closeBrowser(browser);
    await Promise.allSettled([browser.creating.get(runId), ...browser.discovered.values()]);
    await Promise.all([...browser.attached.values()].filter(tab => tab.state.run_id === runId).map(tab => this.closeTab(tab)));
  }

  private closeBrowser(browser: BrowserInstance) {
    return browser.closing ??= this.shutdown(browser).finally(() => { this.browsers.delete(browser.key); });
  }

  private async shutdown(browser: BrowserInstance) {
    await Promise.allSettled([browser.ready, ...browser.creating.values(), ...browser.discovered.values()]);
    await Promise.all([...browser.attached.values()].map(tab => this.closeTab(tab)));
    await browser.stop();
  }
}
