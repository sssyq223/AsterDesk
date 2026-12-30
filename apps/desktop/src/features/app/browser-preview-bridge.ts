import type { BrowserPreviewEvent } from "../../lib/api";
import { browserPluginTab, sessionBrowserTab } from "../../lib/work-panel-tabs";
import type { AppState } from "../../stores/app-state";

type BrowserPreviewState = Pick<AppState,
  | "activeSessionId"
  | "selectingSessionId"
  | "selectSession"
  | "workPanelTabs"
  | "activeWorkPanelTabId"
  | "openWorkPanelTabForSession"
>;

type BrowserPreviewBridge = {
  onBrowserPreview: (listener: (event: BrowserPreviewEvent) => void) => () => void;
  getState: () => BrowserPreviewState;
  onError: (error: unknown) => void;
};

/** Own the async selection and lifetime of Main's Browser UI requests. */
export function subscribeBrowserPreview({
  onBrowserPreview,
  getState,
  onError,
}: BrowserPreviewBridge): () => void {
  let revision = 0;
  let pending: { event: BrowserPreviewEvent; promise: Promise<void> } | undefined;

  const apply = async (event: BrowserPreviewEvent, request: number) => {
    if (!event.sessionId) return;
    const initial = getState();
    if (initial.activeSessionId !== event.sessionId) {
      await initial.selectSession(event.sessionId);
    }
    const state = getState();
    if (request !== revision || state.activeSessionId !== event.sessionId ||
      (state.selectingSessionId && state.selectingSessionId !== event.sessionId)) return;

    // A preview is followed by a no-id reveal from Main. Reuse the selected
    // Browser page instead of manufacturing a second blank tab.
    const existingTab = state.workPanelTabs.find((tab) =>
      tab.id === (event.tabId ?? state.activeWorkPanelTabId) &&
      tab.kind === "plugin" && tab.resource === "pi.browser/browser",
    );
    // An explicit ID names an existing page, never a request for a new guest.
    if (event.reveal && event.tabId && !existingTab) return;
    const tab = event.reveal
      ? existingTab ?? sessionBrowserTab(browserPluginTab(), event.sessionId)
      : browserPluginTab(event.path ?? event.url);
    // Keep previews on the existing location-delivery path. A reveal supplies
    // no new location, so opening an existing page cannot request navigation.
    state.openWorkPanelTabForSession(event.sessionId, tab);
  };

  const off = onBrowserPreview((event) => {
    // Do not supersede a preview's pending selection with its trailing reveal.
    if (event.reveal && !event.tabId && pending?.event.sessionId === event.sessionId) {
      return pending.promise;
    }
    const promise = apply(event, ++revision).catch(onError);
    pending = { event, promise };
    return promise.finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
  });
  return () => {
    revision += 1;
    pending = undefined;
    off();
  };
}
