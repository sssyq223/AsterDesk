import { join } from "node:path";
import type { PluginViewBridge, PluginPanelHost } from "./plugin-panel-host";
import type { PluginViewHost } from "./plugin-view-host";
import type { VisibleSession } from "./services/visible-session";
import { visibleWorkPanelSender, viewLayoutRequest, type ViewBridge } from "./plugin-view-layout";
import { capturePanelRegion } from "./plugin-panel-capture";

/** Main-owned view APIs are intercepted before untrusted plugin channel handlers. */
export function createPluginViewBridge(deps: ViewBridge & {
  pluginViews: PluginViewHost;
  pluginPanels: Pick<PluginPanelHost, "captureSurfaceForSender">;
  visibleSession: Pick<VisibleSession, "snapshot" | "activeSnapshot">;
  getHost: () => unknown;
  currentWorkspacePath: () => string | null;
  layout: (request: ReturnType<typeof viewLayoutRequest>) => void;
}): PluginViewBridge {
  return (event, pluginId, channel, input, context) => {
    if (channel !== "view.setLayout" && channel !== "view.setPlacement" && channel !== "view.captureRegion") return;
    // Gesture metadata has already been sampled by the preload in the direct call stack.
    const gesture = context.userGesture === true;
    return (async () => {
      if (!context.senderIsMainFrame || event.senderFrame !== event.sender.mainFrame) throw new Error("PERMISSION_DENIED: main frame required");
      const loaded = deps.plugins.getLoaded(pluginId);
      const selection = deps.visibleSession.snapshot();
      const host = deps.getHost();
      const workspace = deps.currentWorkspacePath();
      const initial = deps.pluginViews.visibleViewForSender(event.sender.id, true);
      const current = () => deps.plugins.getLoaded(pluginId) === loaded && !!loaded && !loaded.disposing &&
        deps.visibleSession.snapshot() === selection && deps.getHost() === host &&
        deps.currentWorkspacePath() === workspace && deps.pluginActiveInProject(pluginId, workspace);
      if (!current()) throw new Error("PERMISSION_DENIED: inactive view service");
      const panel = !initial && loaded!.permissions.has("ui.panel") && loaded!.manifest.ui?.shape !== "widget" &&
        !!deps.pluginPanels.captureSurfaceForSender(event.sender.id, pluginId,
          loaded!.manifest.ui?.panel ? join(loaded!.path, loaded!.manifest.ui.panel) : undefined);
      if (channel === "view.captureRegion" && panel) {
        const authorized = () => current() && loaded!.permissions.has("ui.panel") && loaded!.manifest.ui?.shape !== "widget";
        return capturePanelRegion(event, input, () => authorized() ? deps.pluginPanels.captureSurfaceForSender(event.sender.id, pluginId,
          loaded!.manifest.ui?.panel ? join(loaded!.path, loaded!.manifest.ui.panel) : undefined) : null, authorized);
      }
      if (!initial || initial.pluginId !== pluginId || !loaded!.permissions.has("ui.view")) throw new Error("PERMISSION_DENIED: live view required");
      const contribution = loaded!.manifest.contributes?.views?.find(view => view.id === initial.viewId);
      if (!contribution || contribution.placement === "sidebar" || initial.htmlPath !== join(loaded!.path, contribution.entry)) {
        throw new Error("PERMISSION_DENIED: current work panel entry required");
      }
      if (channel === "view.setPlacement" && (!gesture || !loaded!.permissions.has("ui.panel"))) {
        throw new Error("PERMISSION_DENIED: placement needs ui.panel and a direct user gesture");
      }
      const session = await deps.visibleSession.activeSnapshot(pluginId);
      const authorized = () => {
        const identity = deps.pluginViews.visibleViewForSender(event.sender.id, true);
        if (!current() || !loaded!.permissions.has("ui.view") || identity?.owner !== initial.owner ||
            loaded!.manifest.contributes?.views?.find(view => view.id === initial.viewId) !== contribution ||
            identity?.runtimeId !== loaded!.runtimeId || identity?.htmlPath !== join(loaded!.path, contribution.entry)) return false;
        try { visibleWorkPanelSender(deps, pluginId, event.sender.id, session, true); return true; } catch { return false; }
      };
      if (!authorized()) throw new Error("PERMISSION_DENIED: view context changed");
      if (channel === "view.captureRegion") {
        return capturePanelRegion(event, input, () => authorized() ? deps.pluginViews.captureSurfaceForSender(event.sender.id) : null, authorized);
      }
      if (channel === "view.setLayout") {
        const request = viewLayoutRequest(deps, pluginId, event.sender.id, input, session);
        deps.layout(request);
        return { applied: true };
      }
      if (!loaded!.permissions.has("ui.panel") || contribution.layout !== "focus") throw new Error("PERMISSION_DENIED: placement needs an editor view");
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_ARGUMENT: expected placement");
      const { placement } = input as Record<string, unknown>;
      if (placement !== "docked" && placement !== "detached") throw new Error("INVALID_ARGUMENT: unsupported placement");
      deps.pluginViews.setPlacement(pluginId, event.sender.id, placement);
      return { placement };
    })();
  };
}
