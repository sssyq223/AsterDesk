import { IPC, type PluginViewLayoutEvent } from "@asterdesk/shared";
import { useEffect, useState } from "react";
import { useAppStore } from "../../stores/app-store";

/** Presentation overrides belong to the current tab, never persisted dock preferences. */
export function usePluginViewLayout(enabled: boolean) {
  const sessionId = useAppStore(state => state.activeSessionId);
  const tab = useAppStore(state => state.workPanelTabs.find(item => item.id === state.activeWorkPanelTabId));
  const view = useAppStore(state => state.pluginViews.find(item => tab?.kind === "plugin" && item.ref === tab.resource));
  const key = enabled && sessionId && view && view.placement !== "sidebar" ? `${sessionId}:${tab!.id}:${view.ref}` : null;
  const [override, setOverride] = useState<{ key: string; event: PluginViewLayoutEvent } | null>(null);
  useEffect(() => {
    if (!key || view?.layout !== "focus" || !window.piDesktop) return;
    return window.piDesktop.on(IPC.event.pluginViewLayout, payload => {
      const event = payload as PluginViewLayoutEvent;
      if (event.ref === view.ref && event.sessionId === sessionId) setOverride({ key, event });
    });
  }, [key, view?.ref, view?.layout, sessionId]);
  // Drop a transient request when its owner leaves; returning to the tab uses its contribution default.
  useEffect(() => { setOverride(current => current?.key === key ? current : null); }, [key]);
  const event = override?.key === key ? override.event : null;
  const mode = key ? event?.mode ?? view?.layout : undefined;
  const managed = !!key && view?.layout !== undefined;
  const maximized = managed ? mode === "focus" : undefined;
  return {
    hideSidebar: mode === "focus" || mode === "wideSplit",
    temporaryWidth: mode === "wideSplit" ? Number.MAX_SAFE_INTEGER : mode === "edit" ? event?.width : undefined,
    maximized,
    toggle: managed ? () => setOverride({ key: key!, event: {
      ref: view!.ref, sessionId: sessionId!, mode: maximized ? "split" : "focus",
    } }) : undefined,
  };
}
