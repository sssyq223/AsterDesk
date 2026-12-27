import type { BrowserState } from "@asterdesk/shared";

export type BrowserTabInfo = {
  tabId: string;
  title: string;
  url: string;
  active: boolean;
  selected: boolean;
  available: boolean;
};
export type BrowserTabMetadata = Pick<BrowserTabInfo, "tabId" | "title" | "url">;
export type LiveBrowserTab = { state: BrowserState; active: boolean; available: boolean };

/** Renderer tab identities encode their owning conversation, not a caller-supplied grant. */
export function parseBrowserGuestIdentity(tabId: string): { sessionId: string; tabId: string } | null {
  const match = /^session:([^:]+):plugin:pi\.browser\/browser(?::.*)?$/.exec(tabId);
  if (!match) return null;
  try {
    const sessionId = decodeURIComponent(match[1]!);
    return sessionId && encodeURIComponent(sessionId) === match[1] ? { sessionId, tabId } : null;
  } catch { return null; }
}

/** Metadata is accepted only from the first-party renderer view-open boundary. */
export class BrowserTabDirectory {
  private readonly sessions = new Map<string, BrowserTabMetadata[]>();

  update(sessionId: string, input: unknown): void {
    if (!Array.isArray(input)) throw new Error("Invalid browser tab directory");
    const tabs: BrowserTabMetadata[] = [];
    const ids = new Set<string>();
    for (const value of input) {
      const item = value as Partial<BrowserTabMetadata> | null;
      if (!item || typeof item.tabId !== "string" ||
        parseBrowserGuestIdentity(item.tabId)?.sessionId !== sessionId || ids.has(item.tabId) ||
        typeof item.title !== "string" || typeof item.url !== "string") {
        throw new Error("Invalid session-owned browser tab metadata");
      }
      ids.add(item.tabId);
      tabs.push({ tabId: item.tabId, title: item.title, url: item.url });
    }
    this.sessions.set(sessionId, tabs);
  }

  list(sessionId: string, live: LiveBrowserTab[], selected?: string): BrowserTabInfo[] {
    const owned = live.filter(tab => tab.state.sessionId === sessionId && tab.state.tabId);
    const states = new Map(owned.map(tab => [tab.state.tabId!, tab]));
    const tabs = new Map((this.sessions.get(sessionId) ?? []).map(tab => [tab.tabId, tab]));
    for (const { state } of owned) {
      if (!tabs.has(state.tabId!)) tabs.set(state.tabId!, { tabId: state.tabId!, title: state.title, url: state.url });
    }
    return [...tabs.values()].map(tab => {
      const live = states.get(tab.tabId);
      return { ...tab, title: live?.state.title || tab.title, url: live?.state.url || tab.url,
        active: live?.active === true, selected: selected === tab.tabId,
        available: live?.available === true };
    });
  }

  removeTab(tabId: string): void {
    for (const [sessionId, tabs] of this.sessions) this.sessions.set(sessionId, tabs.filter(tab => tab.tabId !== tabId));
  }
  removeSession(sessionId: string): void { this.sessions.delete(sessionId); }
  clear(): void { this.sessions.clear(); }
}
