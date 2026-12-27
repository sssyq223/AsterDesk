/** Retained page state returned by the session-owned browser host. */
export type BrowserState = {
  audioMuted?: boolean;
  audible?: boolean;
  sessionId?: string;
  agentConnected?: boolean;
  url: string;
  title: string;
  favicon?: string;
  tabId?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
};

export type BrowserTabInfo = {
  tabId: string;
  title: string;
  url: string;
  active: boolean;
  selected: boolean;
  available: boolean;
};
