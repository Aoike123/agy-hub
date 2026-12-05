import type { SandboxMode } from './types.js';

export type BrowserSessionMode = 'agent' | 'human_takeover' | 'paused_handoff';
export type BrowserActor = 'agent' | 'human';

export class BrowserSessionOwnershipError extends Error {
  constructor() { super('The browser session no longer belongs to the expected run.'); }
}

export type BrowserCursorAction = 'move' | 'click' | 'type' | 'scroll' | 'thinking';

export interface BrowserCursorState {
  x: number;
  y: number;
  action: BrowserCursorAction;
  label: string;
  thinking?: boolean;
  ts: string;
}

export interface BrowserStreamFrame {
  data_base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
  ts: string;
}

export interface BrowserTabSnapshot {
  session_id: string;
  run_id?: string;
  target_id: string;
  url: string;
  title: string;
  mode: BrowserSessionMode;
  sandbox?: SandboxMode;
  handoff_reason?: string;
  loading?: boolean;
  cursor?: BrowserCursorState;
  latest_frame?: BrowserStreamFrame;
  updated_at: string;
}

export type BrowserInputType =
  | 'mouseMove'
  | 'mouseDown'
  | 'mouseUp'
  | 'mouseWheel'
  | 'keyDown'
  | 'keyUp'
  | 'char';

export interface BrowserInputPayload {
  type: BrowserInputType;
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  key?: string;
  code?: string;
  text?: string;
  modifiers?: number;
}

export interface BrowserNavigatePayload {
  action: 'goto' | 'back' | 'forward' | 'reload';
  url?: string;
}

export interface BrowserTakeoverPayload {
  session_id: string;
  action: 'stop' | 'resume';
}

export interface BrowserGuardrailDecision {
  allowed: boolean;
  action: 'allow' | 'sign_in_handoff' | 'payment_blocked' | 'blocked_ssrf' | 'blocked_download';
  reason?: string;
}

export type BrowserStreamEventType = 'frame' | 'cursor' | 'state' | 'handoff' | 'closed';

export interface BrowserSessionController {
  getBrowserUrl(runId?: string, sandbox?: SandboxMode): Promise<string | null>;
  listSessions(runId?: string): BrowserTabSnapshot[];
  listActiveProfileDirs?(): string[];
  getSession(sessionId: string): BrowserTabSnapshot | undefined;
  ensureTab(options: { runId?: string; url?: string; sandbox?: SandboxMode }): Promise<BrowserTabSnapshot>;
  transferSessionOwnership?(sessionId: string, newRunId: string, expectedRunId?: string, sandbox?: SandboxMode): Promise<BrowserTabSnapshot>;
  closeRunSessions(runId: string, options?: { preserveHumanTakeover?: boolean }): Promise<void>;
  subscribe(
    sessionId: string,
    listener: (ev: { type: BrowserStreamEventType; data: unknown }) => void,
  ): () => void;
  dispatchInput(sessionId: string, payload: BrowserInputPayload, actor?: BrowserActor): Promise<{ ok: boolean; error?: string }>;
  navigate(
    sessionId: string,
    payload: BrowserNavigatePayload,
    actor?: BrowserActor,
  ): Promise<{ ok: boolean; session?: BrowserTabSnapshot; decision?: BrowserGuardrailDecision; error?: string }>;
  takeOver(sessionId: string): Promise<{ ok: boolean; session?: BrowserTabSnapshot; error?: string }>;
  resumeAgent(sessionId: string): Promise<{ ok: boolean; session?: BrowserTabSnapshot; error?: string }>;
  captureScreenshot(
    sessionId: string,
  ): Promise<{ ok: boolean; path?: string; name?: string; mime?: string; bytes?: number; error?: string }>;
  closeAll(): Promise<void>;
}
