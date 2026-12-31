import { api } from "../../lib/api";
import { isRemoteProjectPath } from "../../lib/sidebar-session-groups";
import { pluginViewPageKey } from "../../lib/plugin-view-context";
import {
  activateWorkPanelTabState,
  BROWSER_PLUGIN_TAB,
  browserPluginTab,
  hasPluginView,
  pluginWorkPanelTab,
  sessionBrowserTab,
  parsePluginViewRef,
  closeWorkPanelTabState,
  emptyWorkPanelContext,
  fileWorkPanelTab,
  newWorkPanelTab,
  openWorkPanelTabState,
  reorderWorkPanelTabsState,
  replaceWorkPanelTabState,
  sanitizeWorkPanelTabsState,
  switchWorkPanelContextState,
  type WorkPanelContext,
  type WorkPanelTab,
} from "../../lib/work-panel-tabs";
import {
  WORK_PANEL_DEFAULT_WIDTH,
  WORK_PANEL_MIN_WIDTH,
} from "../../lib/work-panel-resize";
import type { AppState } from "../app-state";
import type { StoreAccess } from "./types";

const WORK_PANEL_STORAGE_KEY = "pi.desktop.workPanel";

export function loadWorkPanelWidth(): number {
  try {
    const raw = localStorage.getItem(WORK_PANEL_STORAGE_KEY);
    if (!raw) return WORK_PANEL_DEFAULT_WIDTH;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const width = Number(parsed.width);
    if (!Number.isFinite(width)) return WORK_PANEL_DEFAULT_WIDTH;
    // A dock narrower than its usable minimum is not a width the user can
    // meaningfully have chosen: it is the leftover of a squeeze that should have
    // closed the dock instead. Restore the default rather than resurrect it,
    // otherwise a single bad frame persists a 96px sliver across restarts.
    return Math.round(width) < WORK_PANEL_MIN_WIDTH
      ? WORK_PANEL_DEFAULT_WIDTH
      : Math.round(width);
  } catch {
    return WORK_PANEL_DEFAULT_WIDTH;
  }
}

function saveWorkPanelWidth(width: number): void {
  try {
    localStorage.setItem(WORK_PANEL_STORAGE_KEY, JSON.stringify({ width }));
  } catch {
    // best-effort persistence
  }
}

export function currentWorkPanelContext(state: AppState): WorkPanelContext {
  const tabs = sanitizeWorkPanelTabsState({
    tabs: state.workPanelTabs,
    activeTabId: state.activeWorkPanelTabId,
  });
  return {
    open: state.workPanelOpen,
    sideAskTarget: state.sideAskPanelTarget,
    tabs: tabs.tabs,
    activeTabId: tabs.activeTabId,
    fileRequest: state.workPanelFileRequest,
  };
}

export function switchWorkPanelSession(
  state: AppState,
  nextSessionId?: string,
): Pick<
  AppState,
  | "workPanelContexts"
  | "workPanelOpen"
  | "workPanelTabs"
  | "activeWorkPanelTabId"
  | "workPanelFileRequest"
  | "sideAskPanelTarget"
> {
  const switched = switchWorkPanelContextState(
    state.workPanelContexts,
    state.activeSessionId,
    currentWorkPanelContext(state),
    nextSessionId,
  );
  return {
    sideAskPanelTarget: switched.visible.sideAskTarget ?? null,
    workPanelContexts: switched.contexts,
    workPanelOpen: switched.visible.open,
    workPanelTabs: switched.visible.tabs,
    activeWorkPanelTabId: switched.visible.activeTabId,
    workPanelFileRequest: switched.visible.fileRequest,
  };
}

export type WorkPanelSliceDependencies = StoreAccess & {
  isSessionSelectionPending: (sessionId?: string) => boolean;
};

export function createWorkPanelSlice({
  get,
  set,
  isSessionSelectionPending,
}: WorkPanelSliceDependencies): Pick<
  AppState,
  "toggleSubagentPanel"
  | "closeSubagentPanel"
  | "openWorkPanel"
  | "toggleWorkPanel"
  | "openWorkPanelTab"
  | "openNewWorkPanelTab"
  | "replaceWorkPanelTab"
  | "revealPluginView"
  | "openWorkPanelTabForSession"
  | "updateWorkPanelBrowserState"
  | "activateWorkPanelTab"
  | "reorderWorkPanelTabs"
  | "closeWorkPanelTab"
  | "collapseWorkPanel"
  | "resetWorkPanelContext"
  | "setWorkPanelWidth"
  | "openFileInWorkPanel"
  | "openUrlInWorkPanel"
> {
  let workPanelFileRequestSeq = 0;

  return {
  toggleSubagentPanel: (delegationId) => {
    const state = get();
    const sessionId = state.activeSessionId;
    const id = delegationId.trim();
    if (!sessionId || !id) return;
    if (
      state.subagentPanel?.sessionId === sessionId &&
      state.subagentPanel.delegationId === id
    ) {
      set({ subagentPanel: null });
      return;
    }
    set({ subagentPanel: { sessionId, delegationId: id } });
  },
  closeSubagentPanel: () => set({ subagentPanel: null }),

  openWorkPanel: () => {
    const state = get();
    const sessionId = state.activeSessionId;
    if (!sessionId) return;
    const context = currentWorkPanelContext(state);
    set({
      workPanelOpen: true,
      workPanelContexts: {
        ...state.workPanelContexts,
        [sessionId]: { ...context, open: true },
      },
    });
  },

  toggleWorkPanel: () => {
    const state = get();
    if (state.subagentPanel) {
      state.closeSubagentPanel();
      if (get().workPanelOpen) get().collapseWorkPanel();
      return;
    }
    if (state.workPanelOpen) {
      state.collapseWorkPanel();
      return;
    }
    state.openWorkPanel();
  },

  revealPluginView: ({ pluginId, viewId, sessionId, location }) => {
    const state = get();
    // Unlike a file preview, a plugin reveal must never prime a background panel.
    if (!sessionId || sessionId !== state.activeSessionId || isSessionSelectionPending() ||
        isRemoteProjectPath(state.workspace?.path) || !pluginViewPageKey("session", sessionId, state) ||
        !hasPluginView(state.pluginViews, { pluginId, viewId })) return;
    state.openWorkPanelTabForSession(sessionId, {
      ...pluginWorkPanelTab(pluginId, viewId),
      ...(location ? { location, openRequest: { id: crypto.randomUUID() } } : {}),
    });
  },

  openWorkPanelTabForSession: (sessionId, tab) => {
    if (!sessionId) return;
    tab = sessionBrowserTab(tab, sessionId);
    set((state) => {
      const affectsVisibleSession =
        state.activeSessionId === sessionId &&
        (!isSessionSelectionPending(sessionId));
      const context = affectsVisibleSession
        ? currentWorkPanelContext(state)
        : state.workPanelContexts[sessionId] ?? emptyWorkPanelContext();
      const next = openWorkPanelTabState(
        {
          tabs: context.tabs,
          activeTabId: context.activeTabId,
        },
        tab,
      );
      const fileRequest =
        tab.kind === "file" && tab.resource
          ? {
              path: tab.resource,
              seq: ++workPanelFileRequestSeq,
              ...(tab.mimeType ? { mimeType: tab.mimeType } : {}),
            }
          : context.fileRequest;
      const nextContext: WorkPanelContext = {
        ...context,
        open: true,
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
        ...(affectsVisibleSession
          ? {
              workPanelOpen: true,
              workPanelTabs: next.tabs,
              activeWorkPanelTabId: next.activeTabId,
              workPanelFileRequest: fileRequest,
            }
          : {}),
      };
    });
  },
  updateWorkPanelBrowserState: (event) => {
    const tabId = event.tabId?.trim();
    if (!tabId) return;
    // A guest reports its state again on every CDP connection change, and a
    // connection can go live before the page has committed a URL. Dropping the
    // whole event for a missing URL used to throw that connection flag away, so
    // the tab never showed that the agent was holding it.
    const url = event.url.trim();
    set((state) => {
      for (const [sessionId, retained] of Object.entries(state.workPanelContexts)) {
        const context = sessionId === state.activeSessionId ? currentWorkPanelContext(state) : retained;
        const tab = context.tabs.find((item) => item.id === tabId && item.resource === "pi.browser/browser");
        if (!tab) continue;
        const title = event.title.trim() || undefined;
        const favicon = event.favicon?.trim() || undefined;
        const agentConnected = event.agentConnected === true;
        // Without a URL there is nothing to publish except the connection flag,
        // so the location keeps its last known value.
        const location = url || tab.location;
        if (tab.location === location && tab.title === title && tab.favicon === favicon && tab.agentConnected === agentConnected) return {};
        const nextTab = { ...tab, location, title, favicon, agentConnected };
        const tabs = context.tabs.map((item) => item === tab ? nextTab : item);
        return {
          workPanelContexts: { ...state.workPanelContexts, [sessionId]: { ...context, tabs } },
          ...(sessionId === state.activeSessionId ? { workPanelTabs: tabs } : {}),
        };
      }
      return {};
    });
  },
  openWorkPanelTab: (tab) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    get().openWorkPanelTabForSession(sessionId, tab);
  },
  openNewWorkPanelTab: () => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    get().openWorkPanelTabForSession(sessionId, newWorkPanelTab());
  },
  replaceWorkPanelTab: (sourceTabId, tab) => {
    const owner = get().activeSessionId;
    if (owner) tab = sessionBrowserTab(tab, owner);
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = replaceWorkPanelTabState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        sourceTabId,
        tab,
      );
      const activeTab = next.tabs.find((item) => item.id === next.activeTabId);
      const fileRequest =
        activeTab?.kind === "file" && activeTab.resource
          ? {
              path: activeTab.resource,
              seq: ++workPanelFileRequestSeq,
              ...(activeTab.mimeType ? { mimeType: activeTab.mimeType } : {}),
            }
          : state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        ...currentWorkPanelContext(state),
        open: true,
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        workPanelOpen: true,
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  activateWorkPanelTab: (tabId) => {
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = activateWorkPanelTabState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        tabId,
      );
      const activeTab = next.tabs.find((tab) => tab.id === next.activeTabId);
      const fileRequest =
        activeTab?.kind === "file" && activeTab.resource
          ? {
              path: activeTab.resource,
              seq: ++workPanelFileRequestSeq,
              ...(activeTab.mimeType ? { mimeType: activeTab.mimeType } : {}),
            }
          : state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        open: state.workPanelOpen,
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        activeWorkPanelTabId: next.activeTabId,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  reorderWorkPanelTabs: (sourceTabId, targetTabId, insertAfter) => {
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = reorderWorkPanelTabsState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        sourceTabId,
        targetTabId,
        insertAfter,
      );
      if (next.tabs === state.workPanelTabs) return {};
      const nextContext: WorkPanelContext = {
        open: state.workPanelOpen,
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest: state.workPanelFileRequest,
      };
      return {
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  closeWorkPanelTab: (tabId) => {
    const owner = get();
    const closing = owner.workPanelTabs.find((tab) => tab.id === tabId);
    // Only explicit tab close destroys a guest. Unmount/collapse merely hides it.
    const plugin = closing?.kind === "plugin" ? parsePluginViewRef(closing.resource) : null;
    if (plugin && closing?.resource === "pi.browser/browser") {
      // Browser tab IDs already include their session owner.
      void api.pluginViewClose(plugin.pluginId, plugin.viewId, tabId).catch(() => undefined);
    } else if (plugin) {
      const scope = owner.pluginViews.find(view => view.ref === closing?.resource)?.scope;
      if (pluginViewPageKey(scope, owner.activeSessionId, owner) !== null) {
        void api.pluginViewClose(plugin.pluginId, plugin.viewId, tabId, owner.activeSessionId)
          .catch(() => console.warn("Failed to close plugin view"));
      }
    }
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = closeWorkPanelTabState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        tabId,
      );
      const activeTab = next.tabs.find((tab) => tab.id === next.activeTabId);
      const fileRequest =
        activeTab?.kind === "file" && activeTab.resource
          ? {
              path: activeTab.resource,
              seq: ++workPanelFileRequestSeq,
              ...(activeTab.mimeType ? { mimeType: activeTab.mimeType } : {}),
            }
          : state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        // Closing the final tab leaves the panel open so the user can choose
        // another tool from the new-tab launcher instead of losing the dock.
        open: state.workPanelOpen,
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelOpen: state.workPanelOpen,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  collapseWorkPanel: () => {
    const state = get();
    const sessionId = state.activeSessionId;
    if (!sessionId || !state.workPanelOpen) return;
    set({
      workPanelOpen: false,
      workPanelContexts: {
        ...state.workPanelContexts,
        [sessionId]: { ...currentWorkPanelContext(state), open: false },
      },
    });
  },
  resetWorkPanelContext: () => {
    set((state) => switchWorkPanelSession(state));
  },
  setWorkPanelWidth: (width) => {
    const committedWidth = Math.round(width);
    set({
      workPanelWidth: Math.max(
              committedWidth,
      ),
    });
    saveWorkPanelWidth(get().workPanelWidth);
  },

  openFileInWorkPanel: (path, mimeType) => {
    get().openWorkPanelTab(fileWorkPanelTab(path, mimeType));
  },
  openUrlInWorkPanel: (url) => {
    const hasBrowser = hasPluginView(get().pluginViews, BROWSER_PLUGIN_TAB);
    if (!hasBrowser) {
      if (/^https?:\/\//i.test(url.trim())) {
        void api.browserOpenExternal(url.trim());
      }
      return;
    }
    get().openWorkPanelTab(browserPluginTab(url));
  },
  };
}
