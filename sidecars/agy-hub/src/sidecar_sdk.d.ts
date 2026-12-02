declare module 'sidecar_sdk' {
  export interface ResponseInit {
    contentType?: string;
    status?: number;
    headers?: Record<string, string>;
  }

  export class Response {
    body: string | Uint8Array;
    contentType: string;
    status: number;
    headers?: Record<string, string>;
    constructor(body: string | Uint8Array, init?: ResponseInit);
  }

  export class SidecarApp {
    constructor();
    readonly config: {
      projectId?: string;
      conversationId?: string;
    };
    sendMessage(
      conversationId: string,
      message: string,
      opts?: { title?: string; projectId?: string }
    ): unknown;
    startConversation(
      message: string,
      opts?: { model?: string; projectId?: string }
    ): unknown;
    getConversationMetadata(conversationId: string): unknown;
    page(path: string, handler: () => unknown | Promise<unknown>): void;
    api(
      path: string,
      handler: (
        data: Record<string, unknown>,
        ctx?: { method?: string; url?: string; body?: unknown }
      ) => unknown | Promise<unknown>,
      method?: string
    ): void;
    run(): Promise<unknown>;
    close(): Promise<void>;
  }
}
