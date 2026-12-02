interface SidecarBridge {
  conversationId?: string;
  getWorkspaceUris?: () => Promise<string[]>;
  onWorkspaceChange?: (cb: (uris: string[]) => void) => void;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

interface Window {
  sidecar?: SidecarBridge;
}
