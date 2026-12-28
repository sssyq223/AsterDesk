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

type Letter = "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m"
  | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z";

export type BrowserPressKey =
  | "Enter" | "Tab" | "Escape" | "Backspace" | "Delete" | "ArrowLeft" | "ArrowRight"
  | "ArrowUp" | "ArrowDown" | "Home" | "End" | "Space" | "PageUp" | "PageDown" | "Insert"
  | Letter | Uppercase<Letter> | "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"
  | `F${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12}`;
