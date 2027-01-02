import type { BrowserPreviewEvent } from "../../lib/api";
import { browserPluginTab, sessionBrowserTab } from "../../lib/work-panel-tabs";
import type { AppState } from "../../stores/app-state";

type BrowserPreviewState = Pick<AppState,
  | "activeSessionId"
  | "selectingSessionId"
  | "workPanelContexts"
  | "workPanelTabs"
  | "activeWorkPanelTabId"
  | "openWorkPanelTabForSession"
>;

type BrowserPreviewBridge = {
  onBrowserPreview: (listener: (event: BrowserPreviewEvent) => void) => () => void;
  getState: () => BrowserPreviewState;
  onError: (error: unknown) => void;
};

/** Route Main's Browser UI requests into their owner's panel without selecting a session. */
export function subscribeBrowserPreview({
  onBrowserPreview,
  getState,
  onError,
}: BrowserPreviewBridge): () => void {
  let disposed = false;
  const off = onBrowserPreview((event) => {
    if (disposed || !event.sessionId) return;
    try {
      const state = getState();
      // Match the store's visible/retained routing while a session is loading.
      const context = state.activeSessionId === event.sessionId && state.selectingSessionId !== event.sessionId
        ? { tabs: state.workPanelTabs, activeTabId: state.activeWorkPanelTabId }
        : state.workPanelContexts[event.sessionId];
      // A preview's trailing no-id reveal must reuse its owner's selected page,
      // never another session's visible page or a second blank tab.
      const existingTab = context?.tabs.find((tab) =>
        tab.id === (event.tabId ?? context.activeTabId) &&
        tab.kind === "plugin" && tab.resource === "pi.browser/browser",
      );
      // An explicit ID names an existing page, never a request for a new guest.
      if (event.reveal && event.tabId && !existingTab) return;
      const tab = event.reveal
        ? existingTab ?? sessionBrowserTab(browserPluginTab(), event.sessionId)
        : browserPluginTab(event.path ?? event.url);
      // Reveals preserve the existing location; only previews request navigation.
      state.openWorkPanelTabForSession(event.sessionId, tab);
    } catch (error) {
      onError(error);
    }
  });
  return () => {
    disposed = true;
    off();
  };
}
