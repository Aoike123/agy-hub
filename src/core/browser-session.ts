import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Duplex } from 'node:stream';
import { requestRunApproval } from './approvals.js';
import { browserApprovalGrantKey, evaluateBrowserNavigation, evaluateBrowserNavigationWithDns, isBlockedBrowserDownload,
  sanitizeBrowserLogText, type BrowserDnsLookup } from './browser-guardrails.js';
import { BrowserSessionOwnershipError } from './browser-types.js';
import type {
  BrowserActor, BrowserCursorState, BrowserGuardrailDecision, BrowserInputPayload, BrowserNavigatePayload,
  BrowserSessionController, BrowserSessionMode, BrowserStreamEventType, BrowserTabSnapshot,
} from './browser-types.js';
import { saveUploadedImage } from './media.js';
import { atomicWriteText } from './fs-atomic.js';
import type { ApprovalOutcome, SandboxMode } from './types.js';

export type BrowserApprovalHandler = (req: {
  runId: string;
  sessionId: string;
  toolName: string;
  reason: string;
  reasonCode: string;
  target: string;
  signal: AbortSignal;
}) => Promise<ApprovalOutcome>;

function browserReasonCode(grantKey: string, decision?: BrowserGuardrailDecision): string {
  if (grantKey.startsWith('download:')) return 'download';
  if (grantKey.startsWith('file:')) return 'file';
  if (grantKey.startsWith('loopback:')) return 'loopback';
  if (grantKey.startsWith('data:') || grantKey.startsWith('blob:')) return 'data';
  if (decision?.action === 'payment_blocked') return 'payment';
  if (decision?.reason && /private|internal/i.test(decision.reason)) return 'private';
  return 'other';
}

type Options = {
  dataDir: string;
  browserPath?: string;
  cdpEndpoint?: string;
  env?: NodeJS.ProcessEnv;
  lookup?: BrowserDnsLookup;
  requestApproval?: BrowserApprovalHandler;
};
type Listener = Parameters<BrowserSessionController['subscribe']>[1];
type Frame = { id: string; parentId?: string; url: string };
type TargetInfo = { targetId: string; url?: string; title?: string; openerId?: string };
type DiscoveredTarget = TargetInfo & { type: string };
type CdpEvents = {
  'Target.attachedToTarget': { sessionId: string; targetInfo: DiscoveredTarget; waitingForDebugger: boolean };
  'Target.targetCreated': { targetInfo: DiscoveredTarget };
  'Target.targetDestroyed': { targetId: string };
  'Target.detachedFromTarget': { sessionId: string };
  'Target.targetInfoChanged': { targetInfo: DiscoveredTarget };
  'Runtime.bindingCalled': { name: string; payload: string };
  'Page.frameNavigated': { frame: Frame };
  'Page.navigatedWithinDocument': { frameId: string; url: string };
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

async function settlesWithin(work: Promise<unknown>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.then(() => true), new Promise<boolean>(done => {
      timer = setTimeout(() => done(false), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// CDP uses UTF-8 text messages, with no negotiated extensions or subprotocol.
class NodeWebSocket extends EventTarget {
  readonly OPEN = 1;
  readyState = 0;
  private readonly request: ClientRequest;
  private stream?: Duplex;

  constructor(endpoint: string) {
    super();
    const url = new URL(endpoint);
    if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('Invalid CDP WebSocket URL.');
    const secure = url.protocol === 'wss:';
    url.protocol = secure ? 'https:' : 'http:';
    const key = randomBytes(16).toString('base64');
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const req = this.request = (secure ? httpsRequest : httpRequest)(url, {
      agent: false, headers: { Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    req.once('error', () => this.abort());
    req.once('response', response => { response.destroy(); this.abort(); });
    req.once('upgrade', (response, socket, head) => {
      this.stream = socket;
      socket.on('error', () => this.abort());
      socket.once('close', () => this.finish());
      socket.once('end', () => socket.end());
      if (this.readyState !== 0 || response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket'
        || !response.headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade')
        || response.headers['sec-websocket-accept'] !== accept || response.headers['sec-websocket-extensions']
        || response.headers['sec-websocket-protocol']) { this.abort(); return; }
      this.readyState = this.OPEN;
      if (head.length) socket.unshift(head);
      this.readFrames(socket);
      this.dispatchEvent(new Event('open'));
    });
    req.end();
  }

  private readFrames(socket: Duplex) {
    let header: Buffer | null = null;
    let length: number | undefined;
    let fragments: Buffer[] = [];
    let total = 0;
    const maxBytes = 100 * 1024 * 1024;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    socket.on('readable', () => {
      try {
        while (this.readyState < 3) {
          header ??= socket.read(2);
          if (!header) return;
          const final = Boolean(header[0] & 0x80);
          const opcode = header[0] & 15;
          const size = header[1];
          if ((header[0] & 0x70) || (size & 0x80) || (opcode >= 8 && (!final || size > 125))) return this.abort();
          if (length === undefined) {
            length = size;
            if (size >= 126) {
              const extended: Buffer | null = socket.read(size === 126 ? 2 : 8);
              if (!extended) { length = undefined; return; }
              length = size === 126 ? extended.readUInt16BE() : Number(extended.readBigUInt64BE());
              if (length < (size === 126 ? 126 : 65536)) return this.abort();
            }
            if (length > maxBytes || (opcode < 8 && total + length > maxBytes)) return this.abort();
          }
          const payload: Buffer | null = length ? socket.read(length) : Buffer.alloc(0);
          if (!payload) return;
          header = null;
          length = undefined;
          if (opcode === 8) {
            if (payload.length === 1) return this.abort();
            if (this.readyState === this.OPEN) this.writeFrame(8, payload);
            this.readyState = 2;
            socket.end();
            return;
          }
          if (opcode === 9) { this.writeFrame(10, payload); continue; }
          if (opcode === 10) continue;
          if (opcode !== (fragments.length ? 0 : 1)) return this.abort();
          fragments.push(payload);
          total += payload.length;
          if (final) {
            const data = decoder.decode(fragments.length === 1 ? payload : Buffer.concat(fragments, total));
            fragments = [];
            total = 0;
            if (this.readyState === this.OPEN) this.dispatchEvent(new MessageEvent('message', { data }));
          }
        }
      } catch { this.abort(); }
    });
  }

  private writeFrame(opcode: number, payload: Buffer) {
    const length = payload.length;
    const offset = length < 126 ? 2 : length <= 0xffff ? 4 : 10;
    const frame = Buffer.allocUnsafe(offset + 4 + length);
    frame[0] = 0x80 | opcode;
    frame[1] = 0x80 | (offset === 2 ? length : offset === 4 ? 126 : 127);
    if (offset === 4) frame.writeUInt16BE(length, 2);
    if (offset === 10) frame.writeBigUInt64BE(BigInt(length), 2);
    const mask = randomBytes(4);
    mask.copy(frame, offset);
    for (let i = 0; i < length; i++) frame[offset + 4 + i] = payload[i] ^ mask[i % 4];
    this.stream!.write(frame);
  }

  send(text: string) { this.writeFrame(1, Buffer.from(text)); }

  close() {
    if (this.readyState === 0) return this.abort();
    if (this.readyState !== this.OPEN) return;
    this.readyState = 2;
    this.writeFrame(8, Buffer.alloc(0));
  }

  abort() {
    this.request.destroy();
    this.stream?.destroy();
    this.finish();
  }

  private finish() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

// Flattened CDP sessions share a socket and command ID space. The outer sessionId
// routes events to a tab. Page.screencastFrame's inner sessionId identifies a frame ACK.
class Connection {
  private nextId = 0;
  private pending = new Map<number, (result?: unknown, error?: Error) => void>();
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  private readonly socket: WebSocket | NodeWebSocket;
  readonly browserUrl: string;

  constructor(endpoint: string, event: (event: CdpEvent) => void) {
    const url = new URL(endpoint);
    this.browserUrl = (url.protocol === 'wss:' ? 'https://' : 'http://') + url.host;
    const socket = this.socket = new (globalThis.WebSocket ?? NodeWebSocket)(endpoint);
    this.ready = new Promise((ok, fail) => {
      const timeout = setTimeout(() => { fail(new Error('CDP connection timed out.')); socket.close(); }, timeoutMs);
      socket.addEventListener('open', () => { clearTimeout(timeout); ok(); }, { once: true });
      socket.addEventListener('close', () => { clearTimeout(timeout); fail(new Error('CDP connection closed.')); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timeout); fail(new Error('CDP connection failed.')); });
    });
    this.closed = new Promise(done => socket.addEventListener('close', () => {
      for (const finish of this.pending.values()) finish(undefined, new Error('CDP connection closed.'));
      done();
    }, { once: true }));
    socket.addEventListener('message', eventMessage => {
      const packet = JSON.parse(String((eventMessage as MessageEvent).data));
      if (packet.id !== undefined) {
        const error = packet.error && Object.assign(new Error(message(packet.error.message)), { code: packet.error.code });
        this.pending.get(packet.id)?.(packet.result, error);
      } else if (packet.method) event(packet);
    });
  }

  send<T = void>(method: string, params: object = {}, sessionId?: string, deadline = timeoutMs): Promise<T> {
    return new Promise((ok, fail) => {
      if (this.socket.readyState !== this.socket.OPEN) throw new Error('CDP connection is unavailable.');
      const id = ++this.nextId;
      const timer = setTimeout(() => finish(undefined, new Error(method + ' timed out.')), deadline);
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

  async close() {
    this.socket.close();
    const closed = await settlesWithin(this.closed, 250);
    if (!closed && this.socket instanceof NodeWebSocket) this.socket.abort();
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
  sandbox: SandboxMode;
  interceptionEnabled: boolean;
  fetchReady: Promise<void>;
  managed: boolean;
  humanInteraction: boolean;
  mainFrame: string;
  committedUrl: string;
  grantedScopes: Set<string>;
  deniedScopes: Set<string>;
  pendingApprovals: Map<string, { promise: Promise<boolean>; abort: AbortController }>;
  navigationRevision: number;
  controlRevision: number;
  pendingReplacements: number;
  lastFrameMs: number;
  lastCursorMs: number;
  cursorHoldUntil: number;
  cursorIdleTimer?: NodeJS.Timeout;
  listeners: Set<Listener>;
}

function canFollowPage(owner: Tab, info: TargetInfo) {
  return owner.state.mode === 'agent'
    && (info.openerId ? owner.state.target_id === info.openerId : owner.browser.key !== undefined || owner.state.url === 'about:blank');
}

function hasHumanControl(tab: Tab) {
  return tab.state.mode === 'human_takeover' || tab.state.mode === 'paused_handoff';
}

function inheritTimestamp(previousMs: number, currentMs: number, latest?: { ts: string }) {
  if (latest && currentMs <= previousMs) {
    currentMs = Math.max(Date.now(), previousMs + 1);
    latest.ts = new Date(currentMs).toISOString();
  }
  return Math.max(previousMs, currentMs);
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

function writeProfileOwner(profile: Profile | undefined, runId?: string): void {
  if (!profile?.temporary || !existsSync(profile.dir)) return;
  try {
    atomicWriteText(join(profile.dir, 'agy-hub-owner.json'), JSON.stringify({ run_id: runId ?? '', pid: process.pid }));
  } catch {
    // Ignore transient owner-marker write failures during browser launch or transfer.
  }
}

class BrowserInstance {
  readonly attached = new Map<string, Tab>();
  readonly creating = new Map<string, Promise<BrowserTabSnapshot>>();
  readonly requestedTargets = new Set<Promise<{ targetId: string }>>();
  readonly requestedAttachments = new Map<string, Promise<{ sessionId: string }>>();
  readonly discovered = new Map<string, Promise<void>>();
  readonly startupBlanks = new Set<string>();
  readonly ready: Promise<Connection>;
  autoAttachEnabled = false;
  transferredSessionId?: string;
  startupCleanup?: Promise<void>;
  closing?: Promise<void>;
  private connection?: Connection;
  private process?: ChildProcess;
  private processClosed?: Promise<void>;

  constructor(private readonly options: Options, public key: string | undefined, readonly profile: Profile | undefined,
    public sandbox: SandboxMode,
    onEvent: (browser: BrowserInstance, event: CdpEvent, connection: Connection) => void) {
    this.ready = this.open((event, connection) => onEvent(this, event, connection));
  }

  private async launch(profile: Profile): Promise<string> {
    await mkdir(profile.dir, { recursive: true });
    writeProfileOwner(profile, this.key);
    const env = this.options.env ?? process.env;
    const child = this.process = spawn(this.options.browserPath ?? chromePath(env), [
      '--headless=new', '--window-size=1280,800', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=' + profile.dir,
      '--no-first-run', '--no-default-browser-check', 'about:blank',
    ], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.processClosed = new Promise(done => {
      let drain: NodeJS.Timeout | undefined;
      child.once('exit', () => {
        // Descendants can retain the write end after Chrome exits.
        drain = setTimeout(() => child.stderr?.destroy(), 100).unref();
      });
      child.once('close', () => { clearTimeout(drain); done(); });
    });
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

  private async open(onEvent: (event: CdpEvent, connection: Connection) => void): Promise<Connection> {
    const endpoint = this.options.cdpEndpoint ?? await this.launch(this.profile!);
    const connection: Connection = this.connection = new Connection(endpoint, event => onEvent(event, connection));
    await connection.ready;
    if (this.sandbox !== 'danger-full-access') {
      await connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
        .then(() => { this.autoAttachEnabled = true; })
        .catch(error => {
          if (error.code !== -32601 && !/not found|wasn't found|unsupported|not supported|unknown (?:method|command)|not implemented/i.test(message(error))) {
            throw error;
          }
        });
    }
    await connection.send('Target.setDiscoverTargets', { discover: true });
    return connection;
  }

  async enableAutoAttach(connection: Connection) {
    if (this.autoAttachEnabled) return;
    this.autoAttachEnabled = true;
    await connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      .catch(() => { this.autoAttachEnabled = false; });
  }

  async closeStartupPages(connection: Connection) {
    // A managed target can be announced before its createTarget reply, including
    // another concurrent anonymous tab on the same browser.
    const requests = await Promise.allSettled(this.requestedTargets);
    for (const result of requests) {
      if (result.status === 'fulfilled') this.startupBlanks.delete(result.value.targetId);
    }
    for (const tab of this.attached.values()) if (tab.managed) this.startupBlanks.delete(tab.state.target_id);
    await Promise.all([...this.startupBlanks].map(async targetId => {
      try {
        await connection.send('Target.closeTarget', { targetId });
        for (const tab of this.attached.values()) {
          if (!tab.managed && tab.state.target_id === targetId) this.attached.delete(tab.cdpId);
        }
      }
      catch (error) { if (this.startupBlanks.has(targetId)) throw error; }
    }));
    this.startupBlanks.clear();
  }

  async stop() {
    const connection = this.connection;
    if (this.process && connection) await connection.send('Browser.close', {}, undefined, 300).catch(() => {});
    const socketClosed = connection?.close();
    const child = this.process;
    if (child && this.processClosed) {
      // Let Browser.close flush the profile. A stuck Chrome must also exit if
      // it never completes the WebSocket close handshake.
      if (!await settlesWithin(this.processClosed, 500)) {
        child.kill();
        if (!await settlesWithin(this.processClosed, 1500)) {
          child.kill('SIGKILL');
          await settlesWithin(this.processClosed, 250);
        }
      }
      child.stderr?.destroy();
    }
    await socketClosed;
    if (this.profile?.temporary) {
      await rm(join(this.profile.dir, 'agy-hub-owner.json'), { force: true }).catch(() => {});
      await rm(this.profile.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

export class BrowserSessionManager implements BrowserSessionController {
  private readonly tabs = new Map<string, Tab>();
  private readonly browsers = new Map<string | undefined, BrowserInstance>();
  private closing?: Promise<void>;

  constructor(private readonly options: Options) {}

  private browserKey(runId?: string) { return this.options.cdpEndpoint === undefined ? runId : undefined; }

  private browserFor(runId?: string, sandbox: SandboxMode = 'workspace-write') {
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
    const browser = new BrowserInstance(this.options, key, profile, sandbox, (source, event, connection) => this.onEvent(source, event, connection));
    this.browsers.set(key, browser);
    const disconnected = () => this.closeBrowser(browser);
    void browser.ready.then(connection => connection.closed).then(disconnected, disconnected).catch(() => {});
    return browser;
  }

  async getBrowserUrl(runId?: string, sandbox?: SandboxMode): Promise<string | null> {
    if (this.closing) return null;
    const browser = this.browserFor(runId, sandbox);
    if (browser.closing) { await browser.closing; return this.getBrowserUrl(runId, sandbox); }
    try { return (await browser.ready).browserUrl; }
    catch { await this.closeBrowser(browser); return null; }
  }

  listActiveProfileDirs(): string[] {
    const dirs = new Set<string>();
    for (const browser of this.browsers.values()) {
      if (browser.profile?.dir) dirs.add(resolve(browser.profile.dir));
    }
    return [...dirs];
  }

  listSessions(runId?: string): BrowserTabSnapshot[] {
    const sessions: BrowserTabSnapshot[] = [];
    for (const tab of this.tabs.values()) {
      if (runId !== undefined && tab.state.run_id !== runId) continue;
      sessions.push(structuredClone(tab.state));
    }
    return sessions;
  }
  getSession(id: string) {
    const tab = this.tabs.get(id);
    return tab && structuredClone(tab.state);
  }

  async transferSessionOwnership(sessionId: string, newRunId: string, expectedRunId?: string, sandbox?: SandboxMode): Promise<BrowserTabSnapshot> {
    const tab = this.tabs.get(sessionId);
    if (!tab || !newRunId.trim() || this.closing || tab.browser.closing || !tab.browser.attached.has(tab.cdpId)) {
      throw new Error('Browser session is unavailable.');
    }
    if (expectedRunId !== undefined && tab.state.run_id !== expectedRunId) throw new BrowserSessionOwnershipError();
    const browser = tab.browser;
    const key = this.browserKey(newRunId);
    const destination = this.browsers.get(key);
    if ((destination && destination !== browser) || (tab.state.run_id !== newRunId
      && (browser.creating.has(newRunId) || [...this.tabs.values()].some(other => other.state.run_id === newRunId)))) {
      throw new Error('The destination run already owns a browser session.');
    }
    if (browser.key !== key) {
      if (browser.key === undefined && [...browser.attached.values()].some(other => other !== tab && other.managed)) {
        throw new Error('The browser profile is shared with another session.');
      }
      this.browsers.delete(browser.key);
      browser.key = key;
      this.browsers.set(key, browser);
    }
    if (key !== undefined) browser.transferredSessionId = sessionId;
    writeProfileOwner(browser.profile, newRunId);
    if (sandbox !== undefined) {
      browser.sandbox = sandbox;
      if (sandbox !== 'danger-full-access') await browser.enableAutoAttach(tab.connection);
    }
    // A dedicated profile moves as a unit. A shared endpoint keeps its other owners.
    const ownedTargets = [...browser.attached.values()].filter(owned => browser.key !== undefined || owned === tab);
    const changed: Tab[] = [];
    for (const owned of ownedTargets) {
      let dirty = false;
      if (owned.state.run_id !== newRunId) {
        owned.state.run_id = newRunId;
        dirty = true;
      }
      if (sandbox !== undefined && owned.sandbox !== sandbox) {
        owned.sandbox = owned.state.sandbox = sandbox;
        await this.syncInterception(owned);
        dirty = true;
      }
      if (dirty) changed.push(owned);
    }
    for (const owned of changed) this.emit(owned, 'state');
    return structuredClone(tab.state);
  }

  async ensureTab(options: { runId?: string; url?: string; sandbox?: SandboxMode }): Promise<BrowserTabSnapshot> {
    if (this.closing) throw new Error('Browser is closing.');
    const sandbox = options.sandbox ?? 'workspace-write';
    const browser = this.browserFor(options.runId, sandbox);
    if (browser.closing) { await browser.closing; return this.ensureTab(options); }
    const key = options.runId ?? randomUUID();
    const pending = browser.creating.get(key);
    if (pending) return structuredClone(await pending);
    const transferred = browser.transferredSessionId && this.tabs.get(browser.transferredSessionId);
    const existing = options.runId !== undefined && (transferred && transferred.state.run_id === options.runId
      ? transferred : [...this.tabs.values()].find(tab => tab.browser === browser && tab.state.run_id === options.runId));
    if (existing) {
      if (options.sandbox !== undefined && existing.sandbox !== options.sandbox) {
        existing.sandbox = existing.state.sandbox = options.sandbox;
        if (options.sandbox !== 'danger-full-access') await browser.enableAutoAttach(existing.connection);
        await this.syncInterception(existing);
        this.emit(existing, 'state');
      }
      return structuredClone(existing.state);
    }
    const work = this.createTab(browser, { ...options, sandbox }).finally(() => browser.creating.delete(key));
    browser.creating.set(key, work);
    try { return await work; } catch (error) {
      if (browser.profile && !browser.attached.size && !browser.creating.size) await this.closeBrowser(browser);
      throw error;
    }
  }

  private async createTab(browser: BrowserInstance, { runId, url, sandbox }: { runId?: string; url?: string; sandbox: SandboxMode }) {
    const connection = await browser.ready;
    browser.sandbox = sandbox;
    if (sandbox !== 'danger-full-access') await browser.enableAutoAttach(connection);
    const request = connection.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank', newWindow: true, background: false, width: 1280, height: 800,
    });
    browser.requestedTargets.add(request);
    let tab: Tab;
    try {
      const target = await request;
      tab = await this.attachTab(browser, connection, target, runId, sandbox);
      this.tabs.set(tab.state.session_id, tab);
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

  private attachedTab(browser: BrowserInstance, targetId: string) {
    return [...browser.attached.values()].find(tab => tab.state.target_id === targetId);
  }

  private async enableInterception(connection: Connection, sessionId: string) {
    await connection.send('Fetch.enable', { patterns: [
      { urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' },
    ] }, sessionId);
    await connection.send('Network.enable', {}, sessionId);
    await connection.send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
  }

  private async syncInterception(tab: Tab) {
    if (tab.sandbox === 'danger-full-access') {
      for (const pending of tab.pendingApprovals.values()) pending.abort.abort();
      if (tab.interceptionEnabled) {
        tab.interceptionEnabled = false;
        await tab.connection.send('Fetch.disable', {}, tab.cdpId).catch(() => {});
      }
      return;
    }
    if (!tab.interceptionEnabled) {
      tab.interceptionEnabled = true;
      tab.fetchReady = this.enableInterception(tab.connection, tab.cdpId);
      await tab.fetchReady;
    }
  }

  private guardPage(browser: BrowserInstance, connection: Connection, sessionId: string, info: TargetInfo,
    runId: string | undefined, sandbox: SandboxMode = browser.sandbox): Tab {
    const url = info.url || 'about:blank';
    const shouldIntercept = sandbox !== 'danger-full-access';
    const initial = shouldIntercept && url !== 'about:blank' ? evaluateBrowserNavigation(url) : undefined;
    const handoff = initial?.action === 'sign_in_handoff';
    const fetchReady = shouldIntercept ? this.enableInterception(connection, sessionId) : Promise.resolve();
    const tab: Tab = {
      cdpId: sessionId, browser, connection, sandbox, interceptionEnabled: shouldIntercept,
      fetchReady, managed: false, humanInteraction: false, mainFrame: info.targetId, committedUrl: url,
      grantedScopes: new Set(), deniedScopes: new Set(), pendingApprovals: new Map(), listeners: new Set(),
      navigationRevision: 0, controlRevision: 0, pendingReplacements: 0,
      lastFrameMs: -Infinity, lastCursorMs: -Infinity, cursorHoldUntil: 0,
      state: { session_id: randomUUID(), target_id: info.targetId, run_id: runId, url,
        title: sanitizeBrowserLogText(info.title || ''), sandbox,
        mode: handoff ? 'paused_handoff' : 'agent', ...(handoff ? { handoff_reason: initial.reason } : {}),
        updated_at: new Date().toISOString() },
    };
    browser.attached.set(sessionId, tab);
    return tab;
  }

  private async attachTab(browser: BrowserInstance, connection: Connection, info: TargetInfo,
    runId?: string, sandbox: SandboxMode = browser.sandbox) {
    const { targetId } = info;
    let tab: Tab | undefined;
    try {
      tab = this.attachedTab(browser, targetId);
      if (!tab) {
        const request = connection.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
        browser.requestedAttachments.set(targetId, request);
        try {
          const { sessionId } = await request;
          // Chrome can report its automatic session before the explicit attach replies.
          tab = this.attachedTab(browser, targetId) ?? this.guardPage(browser, connection, sessionId, info, runId, sandbox);
          if (sessionId !== tab.cdpId) {
            await tab.fetchReady;
            await connection.send('Target.detachFromTarget', { sessionId }).catch(() => {});
          }
        } finally { browser.requestedAttachments.delete(targetId); }
      }
      tab.managed = true;
      tab.state.run_id = browser.key ?? runId;
      const sessionId = tab.cdpId;
      await tab.fetchReady;
      if (tab.sandbox !== sandbox) {
        tab.sandbox = tab.state.sandbox = sandbox;
        await this.syncInterception(tab);
      }
      await connection.send('Page.enable', {}, sessionId);
      await connection.send('Runtime.enable', {}, sessionId);
      await connection.send('Runtime.addBinding', { name: cursorBindingName }, sessionId);
      await connection.send('Page.addScriptToEvaluateOnNewDocument', { source: cursorObserverScript }, sessionId);
      try { await connection.send('Runtime.evaluate', { expression: cursorObserverScript }, sessionId); }
      catch { /* A navigation during setup will run the registered new-document script. */ }
      await connection.send('Page.startScreencast', {
        format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2,
      }, sessionId);
      if (!browser.attached.has(sessionId)) throw new Error('Browser target closed during setup.');
      return tab;
    } catch (error) {
      if (tab) await this.closeTab(tab);
      else await connection.send('Target.closeTarget', { targetId }).catch(() => {});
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
    if (browser.closing || this.tabs.get(ownerId) !== owner || this.attachedTab(browser, info.targetId)?.managed) return;
    const tab = await this.attachTab(browser, owner.connection, info, owner.state.run_id, owner.sandbox);
    const ownerAttached = browser.attached.has(owner.cdpId);
    if (this.tabs.get(ownerId) !== owner || (ownerAttached && !canFollowPage(owner, info))) {
      this.tabs.set(tab.state.session_id, tab);
      return;
    }
    if (!ownerAttached && owner.state.mode !== 'agent') this.setMode(tab, owner.state.mode, owner.state.handoff_reason);
    // Keep the published session and its SSE subscribers on the page the agent opened.
    tab.state.run_id = owner.state.run_id;
    tab.lastFrameMs = inheritTimestamp(owner.lastFrameMs, tab.lastFrameMs, tab.state.latest_frame);
    tab.lastCursorMs = inheritTimestamp(owner.lastCursorMs, tab.lastCursorMs, tab.state.cursor);
    [tab.state.session_id, owner.state.session_id] = [owner.state.session_id, tab.state.session_id];
    [tab.listeners, owner.listeners] = [owner.listeners, tab.listeners];
    this.tabs.set(tab.state.session_id, tab);
    if (ownerAttached) this.tabs.set(owner.state.session_id, owner);
    this.emit(tab, 'state');
    if (tab.state.latest_frame) this.emit(tab, 'frame', tab.state.latest_frame);
  }

  private onTarget(browser: BrowserInstance, info: DiscoveredTarget, created: boolean) {
    if (info.type !== 'page' || info.url !== 'about:blank') browser.startupBlanks.delete(info.targetId);
    else if (browser.profile && !browser.startupCleanup) browser.startupBlanks.add(info.targetId);

    const tab = this.attachedTab(browser, info.targetId);
    if (tab && !created) {
      if (info.title !== undefined && tab.state.title !== info.title) {
        tab.state.title = sanitizeBrowserLogText(info.title);
        if (tab.managed) this.emit(tab, 'state');
      }
      if (!tab.managed && info.url && info.url !== tab.committedUrl) {
        tab.committedUrl = tab.state.url = info.url;
      }
    }
    if (tab?.managed || info.type !== 'page' || browser.closing || browser.discovered.has(info.targetId)) return;
    if (!created && (!info.url || info.url === 'about:blank')) return;

    const owner = this.pageOwner(browser, info, created);
    if (!owner) return;
    // Keep the published ID and subscribers until a replacement is ready or all attempts fail.
    ++owner.pendingReplacements;
    const work = this.trackPage(owner, info).catch(() => {}).finally(() => {
      browser.discovered.delete(info.targetId);
      if (--owner.pendingReplacements === 0 && !browser.attached.has(owner.cdpId)) this.unpublish(owner);
    });
    browser.discovered.set(info.targetId, work);
  }

  private pageOwner(browser: BrowserInstance, info: TargetInfo, created: boolean) {
    const owners = [...this.tabs.values()].filter(tab => {
      if (tab.browser !== browser || !browser.attached.has(tab.cdpId) || !canFollowPage(tab, info)) return false;
      const { run_id } = tab.state;
      if (run_id !== undefined) return !browser.creating.has(run_id);
      return !browser.creating.size && (!!info.openerId || !created || browser.profile !== undefined);
    });
    const owner = owners[0];
    if (browser.key !== undefined) return owners.find(tab => tab.state.session_id === browser.transferredSessionId) ?? owner;
    if (!owner || owners.some(tab => tab.state.run_id !== owner.state.run_id)
      || (owners.length > 1 && (!created || owner.state.run_id === undefined))) return;
    return owner;
  }

  private async onAttached(browser: BrowserInstance, connection: Connection, event: CdpEvents['Target.attachedToTarget']) {
    const { targetInfo: info, sessionId, waitingForDebugger } = event;
    const detach = () => connection.send('Target.detachFromTarget', { sessionId });
    const releaseUnmanaged = async () => {
      try {
        if (waitingForDebugger) await connection.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
      } finally { await detach(); }
    };
    if (browser.closing) return;
    if (info.type !== 'page') return releaseUnmanaged();
    // An explicit attach also emits this event. Its command reply owns that session.
    const request = browser.requestedAttachments.get(info.targetId);
    if (request && !waitingForDebugger && (await request).sessionId === sessionId) return;
    const owner = this.pageOwner(browser, info, true);
    let tab = this.attachedTab(browser, info.targetId);
    if (!tab && !browser.profile && !owner && !browser.discovered.has(info.targetId)) {
      // Leave unrelated pages on a shared CDP endpoint under their existing owner's control.
      const requested = await Promise.allSettled(browser.requestedTargets);
      if (!requested.some(r => r.status === 'fulfilled' && r.value.targetId === info.targetId)) return releaseUnmanaged();
      tab = this.attachedTab(browser, info.targetId);
    }
    tab ??= this.guardPage(browser, connection, sessionId, info, browser.key ?? owner?.state.run_id,
      owner?.sandbox ?? browser.sandbox);
    this.onTarget(browser, info, true);
    try {
      await tab.fetchReady;
      if (waitingForDebugger) await connection.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
    } catch {
      if (tab.cdpId === sessionId) await this.closeTab(tab);
    }
    if (sessionId !== tab.cdpId) await detach();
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
    for (const pending of tab.pendingApprovals.values()) pending.abort.abort();
    tab.pendingApprovals.clear();
    tab.browser.attached.delete(tab.cdpId);
    if (tab.pendingReplacements === 0) this.unpublish(tab);
  }

  private unpublish(tab: Tab) {
    if (this.tabs.get(tab.state.session_id) !== tab) return;
    this.tabs.delete(tab.state.session_id);
    delete tab.state.latest_frame;
    this.emit(tab, 'closed');
    tab.listeners.clear();
  }

  private setMode(tab: Tab | undefined, mode: BrowserSessionMode, reason?: string) {
    if (!tab) return { ok: false, error: 'Unknown browser session.' };
    ++tab.controlRevision;
    tab.humanInteraction = mode === 'human_takeover';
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

  async takeOver(id: string) { return this.setMode(this.tabs.get(id), 'human_takeover'); }
  async resumeAgent(id: string) {
    const tab = this.tabs.get(id);
    if (tab && tab.sandbox !== 'danger-full-access') {
      for (const url of [tab.state.url, tab.committedUrl]) {
        const decision = evaluateBrowserNavigation(url, { grantedScopes: tab.grantedScopes });
        if (decision.action === 'sign_in_handoff') {
          return { ...this.setMode(tab, 'paused_handoff', decision.reason), ok: false, error: decision.reason };
        }
      }
    }
    return this.setMode(tab, 'agent');
  }
  async pauseForHandoff(id: string, reason: string) { return this.setMode(this.tabs.get(id), 'paused_handoff', reason); }

  private controlError(tab: Tab | undefined, actor: BrowserActor) {
    if (!tab || !tab.browser.attached.has(tab.cdpId) || this.closing || tab.browser.closing) return 'Browser session is unavailable.';
    if (actor === 'human' && !hasHumanControl(tab)) return 'Take over the tab before sending human input.';
    if (actor !== 'human' && (actor !== 'agent' || tab.state.mode !== 'agent')) return 'Agent control is paused: ' + tab.state.mode;
  }

  updateCursor(id: string, cursor: Omit<BrowserCursorState, 'ts'> & { ts?: string }) {
    return this.recordCursor(this.tabs.get(id), cursor);
  }

  private recordCursor(tab: Tab | undefined, cursor: Omit<BrowserCursorState, 'ts'>) {
    const error = this.controlError(tab, 'agent');
    if (!tab || error) return { ok: false, error };
    clearCursorIdleTimer(tab);
    if (cursor.action !== 'thinking') {
      const timer = setTimeout(() => {
        const last = tab.state.cursor;
        if (tab.cursorIdleTimer === timer && tab.state.mode === 'agent' && last) {
          this.recordCursor(tab, { x: last.x, y: last.y, action: 'thinking', thinking: true, label: '' });
        }
      }, 2200);
      tab.cursorIdleTimer = timer.unref();
    }
    const now = Date.now();
    if (cursor.action === 'move' && now < tab.cursorHoldUntil) return { ok: true };
    tab.cursorHoldUntil = cursor.action === 'click' || cursor.action === 'type' ? now + 600 : 0;
    const label = sanitizeBrowserLogText(cursor.label).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 28).trimEnd();
    tab.lastCursorMs = Math.max(now, tab.lastCursorMs + 1);
    tab.state.cursor = { ...cursor, label, ts: new Date(tab.lastCursorMs).toISOString() };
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
    this.recordCursor(tab, { action, x: frameCoordinate(x, vw, width), y: frameCoordinate(y, vh, height),
      label: typeof label === 'string' ? label : '', thinking: false });
  }

  async dispatchInput(id: string, payload: BrowserInputPayload, actor: BrowserActor = 'agent') {
    const tab = this.tabs.get(id);
    const error = this.controlError(tab, actor);
    if (!tab || error) return { ok: false, error };
    const { type, x = 0, y = 0, button, clickCount, deltaX, deltaY, key, code, text, modifiers } = payload;
    const mouseTypes = { mouseMove: 'mouseMoved', mouseDown: 'mousePressed', mouseUp: 'mouseReleased', mouseWheel: 'mouseWheel' } as const;
    try {
      if (actor === 'human') tab.humanInteraction = true;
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

  private confirmBrowserAccess(tab: Tab, req: {
    grantKey: string;
    toolName: 'browser_navigation' | 'browser_download';
    reason: string;
    reasonCode: string;
    target: string;
  }): Promise<boolean> {
    if (tab.sandbox === 'danger-full-access' || tab.grantedScopes.has(req.grantKey)) return Promise.resolve(true);
    if (tab.deniedScopes.has(req.grantKey)) return Promise.resolve(false);
    const existing = tab.pendingApprovals.get(req.grantKey);
    if (existing) return existing.promise;
    const runId = tab.state.run_id;
    if (!runId && !this.options.requestApproval) {
      if (tab.state.mode === 'agent') this.setMode(tab, 'paused_handoff', req.reason);
      return Promise.resolve(false);
    }
    const abort = new AbortController();
    const promise = (async () => {
      try {
        const outcome = this.options.requestApproval
          ? await this.options.requestApproval({
            runId: runId ?? '',
            sessionId: tab.state.session_id,
            toolName: req.toolName,
            reason: req.reason,
            reasonCode: req.reasonCode,
            target: req.target,
            signal: abort.signal,
          })
          : await requestRunApproval({
            dataDir: this.options.dataDir,
            runId: runId!,
            sessionId: tab.state.session_id,
            toolName: req.toolName,
            reason: req.reason,
            reasonCode: req.reasonCode,
            command: req.target,
            timeoutMs: 0,
            signal: abort.signal,
          });
        if (outcome === 'allowed-once' || tab.sandbox === 'danger-full-access') {
          tab.deniedScopes.delete(req.grantKey);
          tab.grantedScopes.add(req.grantKey);
          return true;
        }
        if (outcome === 'rejected') {
          tab.deniedScopes.add(req.grantKey);
        }
        return false;
      } catch {
        return false;
      } finally {
        if (tab.pendingApprovals.get(req.grantKey)?.abort === abort) {
          tab.pendingApprovals.delete(req.grantKey);
        }
      }
    })();
    tab.pendingApprovals.set(req.grantKey, { promise, abort });
    return promise;
  }

  async navigate(id: string, payload: BrowserNavigatePayload, actor: BrowserActor = 'agent') {
    const tab = this.tabs.get(id);
    const error = this.controlError(tab, actor);
    if (!tab || error) return { ok: false, error };
    const send = tab.connection.send.bind(tab.connection);
    try {
      let url = payload.action === 'goto' ? payload.url ?? '' : tab.state.url;
      if (payload.action === 'goto' && !url.trim()) {
        return { ok: false, error: 'Navigation requires a URL.' };
      }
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
      if (actor === 'human') {
        tab.humanInteraction = true;
        const grantKey = browserApprovalGrantKey(url);
        if (grantKey) {
          tab.deniedScopes.delete(grantKey);
          tab.grantedScopes.add(grantKey);
        }
      } else if (tab.sandbox !== 'danger-full-access' && !(url === 'about:blank' && payload.action !== 'goto')) {
        const decision = evaluateBrowserNavigation(url, { grantedScopes: tab.grantedScopes });
        if (decision.action === 'sign_in_handoff') {
          this.setMode(tab, 'paused_handoff', decision.reason);
          return { ok: false, decision, error: decision.reason, session: structuredClone(tab.state) };
        }
        if (!decision.allowed) {
          const grantKey = browserApprovalGrantKey(url) ?? ('url:' + url.slice(0, 128));
          const approved = await this.confirmBrowserAccess(tab, {
            grantKey,
            toolName: 'browser_navigation',
            reason: decision.reason || 'Browser navigation requires confirmation.',
            reasonCode: browserReasonCode(grantKey, decision),
            target: sanitizeBrowserLogText(url),
          });
          const changed = this.controlError(tab, actor);
          if (changed) return { ok: false, error: changed };
          if (!approved) {
            return { ok: false, decision, error: decision.reason, session: structuredClone(tab.state) };
          }
        }
      }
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
      return { ok: true, decision: { allowed: true, action: 'allow' } as BrowserGuardrailDecision, session: structuredClone(tab.state) };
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

  private async handleRequest(tab: Tab, request: CdpEvents['Fetch.requestPaused']) {
    const { requestId, resourceType, responseHeaders } = request;
    const url = request.request.url;
    const finishRequest = async (allow: boolean) => {
      try {
        await (allow
          ? tab.connection.send('Fetch.continueRequest', { requestId }, tab.cdpId)
          : tab.connection.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, tab.cdpId));
      } catch (error) {
        if (tab.interceptionEnabled) throw error;
      }
    };
    if (tab.sandbox === 'danger-full-access') return finishRequest(true);
    const controlRevision = tab.controlRevision;
    const human = tab.humanInteraction;
    const resolved = await evaluateBrowserNavigationWithDns(url, {
      grantedScopes: tab.grantedScopes,
      resourceType,
      lookup: this.options.lookup,
    });
    if (!tab.browser.attached.has(tab.cdpId) || tab.browser.closing) return;
    if ((tab.sandbox as SandboxMode) === 'danger-full-access') return finishRequest(true);

    const disposition = responseHeaders?.find(header => header.name.toLowerCase() === 'content-disposition')?.value ?? '';
    const filenames = [...disposition.matchAll(/(?:^|;)\s*filename\*?\s*=\s*(?:"([^"]*)"|([^;]*))/gi)]
      .map(match => (match[1] ?? match[2]).trim());
    const contentType = responseHeaders?.find(header => header.name.toLowerCase() === 'content-type')?.value;
    const isDownload = /^attachment\b/i.test(disposition) || /^application\/octet-stream\b/i.test(contentType ?? '');
    const dangerousName = filenames.find(name => isBlockedBrowserDownload(name));
    const blockedDownload = Boolean(dangerousName) || (isDownload && isBlockedBrowserDownload(url));
    const downloadTarget = dangerousName || url;
    const downloadGrantKey = 'download:' + downloadTarget.toLowerCase();

    if (resolved.action === 'sign_in_handoff') {
      if (human && controlRevision === tab.controlRevision && hasHumanControl(tab)) {
        return finishRequest(true);
      }
      if (tab.state.mode === 'agent') this.setMode(tab, 'paused_handoff', resolved.reason);
      return finishRequest(false);
    }

    if (!resolved.allowed) {
      const grantKey = browserApprovalGrantKey(url) ?? ('url:' + url.slice(0, 128));
      const approved = await this.confirmBrowserAccess(tab, {
        grantKey,
        toolName: 'browser_navigation',
        reason: resolved.reason || 'Browser navigation requires confirmation.',
        reasonCode: browserReasonCode(grantKey, resolved),
        target: sanitizeBrowserLogText(url),
      });
      if (!tab.browser.attached.has(tab.cdpId) || tab.browser.closing) return;
      return finishRequest(approved);
    }

    if (blockedDownload && !tab.grantedScopes.has(downloadGrantKey)) {
      const approved = await this.confirmBrowserAccess(tab, {
        grantKey: downloadGrantKey,
        toolName: 'browser_download',
        reason: 'Potentially dangerous file download requires confirmation.',
        reasonCode: browserReasonCode(downloadGrantKey),
        target: sanitizeBrowserLogText(downloadTarget),
      });
      if (!tab.browser.attached.has(tab.cdpId) || tab.browser.closing) return;
      return finishRequest(approved);
    }

    return finishRequest(true);
  }

  private onEvent(browser: BrowserInstance, event: CdpEvent, connection: Connection) {
    if (event.method === 'Target.attachedToTarget') {
      void this.onAttached(browser, connection, event.params).catch(() => {});
      return;
    }
    if (event.method === 'Target.targetDestroyed') {
      browser.startupBlanks.delete(event.params.targetId);
      const tab = this.attachedTab(browser, event.params.targetId);
      if (tab) this.forget(tab);
      return;
    }
    if (event.method === 'Target.targetCreated' || event.method === 'Target.targetInfoChanged') {
      this.onTarget(browser, event.params.targetInfo, event.method === 'Target.targetCreated');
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
        void this.handleRequest(tab, event.params).catch(() => this.closeTab(tab));
        break;
      case 'Page.frameNavigated': {
        const { id, parentId, url } = event.params.frame;
        if (!parentId) {
          ++tab.navigationRevision;
          if (url === 'about:blank') tab.state.loading = false;
          if (tab.committedUrl !== url) {
            tab.state.latest_frame = undefined;
            delete tab.state.cursor;
            clearCursorIdleTimer(tab);
            tab.cursorHoldUntil = 0;
          }
          tab.committedUrl = url;
          tab.mainFrame = id;
          tab.state.url = url;
          this.emit(tab, 'state');
        }
        break;
      }
      case 'Page.navigatedWithinDocument':
        if (event.params.frameId === tab.mainFrame) {
          ++tab.navigationRevision;
          tab.committedUrl = event.params.url;
          tab.state.url = event.params.url;
          this.emit(tab, 'state');
        }
        break;
      case 'Page.frameStartedLoading':
      case 'Page.frameStoppedLoading':
        if (event.params.frameId === tab.mainFrame) {
          tab.state.loading = event.method === 'Page.frameStartedLoading';
          this.emit(tab, 'state');
          if (!tab.state.loading && tab.state.url !== 'about:blank' && tab.state.mode === 'agent' && !tab.state.cursor) {
            const { width, height } = cursorFrameSize(tab);
            this.recordCursor(tab, { x: Math.round(width * 0.5), y: Math.round(height * 0.36),
              action: 'thinking', thinking: true, label: '' });
          }
        }
        break;
      case 'Page.screencastFrame': {
        const { data, metadata, sessionId } = event.params;
        void tab.connection.send('Page.screencastFrameAck', { sessionId }, tab.cdpId).catch(() => {});
        tab.lastFrameMs = Math.max(Date.now(), tab.lastFrameMs + 1);
        tab.state.latest_frame = { data_base64: data, mime: 'image/jpeg', width: metadata.deviceWidth,
          height: metadata.deviceHeight, ts: new Date(tab.lastFrameMs).toISOString() };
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
    if (!tab.browser.attached.has(tab.cdpId)) return;
    this.forget(tab);
    await tab.connection.send('Target.closeTarget', { targetId: tab.state.target_id }, undefined,
      tab.browser.closing ? 300 : timeoutMs).catch(() => {});
  }

  async closeRunSessions(runId: string, { preserveHumanTakeover = false }: { preserveHumanTakeover?: boolean } = {}): Promise<void> {
    const browser = this.browsers.get(this.browserKey(runId));
    if (!browser) return;
    // Every tab and pending creation on an owned instance belongs to this run.
    if (browser.closing || (browser.profile && !preserveHumanTakeover)) return this.closeBrowser(browser);
    await Promise.allSettled([browser.creating.get(runId), ...browser.discovered.values()]);
    const tabs = [...browser.attached.values()].filter(tab => tab.state.run_id === runId
      && (!preserveHumanTakeover || tab.state.mode === 'agent'));
    await Promise.all(tabs.map(tab => this.closeTab(tab)));
    if (browser.profile && !browser.attached.size && !browser.creating.size && !browser.discovered.size) {
      await this.closeBrowser(browser);
    }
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
