import type { PluginActiveSession } from "@asterdesk/plugin-sdk";
import type { PluginRuntime } from "./plugin-runtime";
import type { PluginViewHost } from "./plugin-view-host";
import { isLocalViewSession, pluginViewScope, resolvePluginViewInstance } from "./plugin-view-scope";

export type ViewBridge = {
  plugins: Pick<PluginRuntime, "getLoaded">;
  pluginViews: Pick<PluginViewHost, "visibleViewForSender">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null) => boolean;
};

/** Identity comes from the live page and a Host-verified current local session. */
export function visibleWorkPanelSender(bridge: ViewBridge, pluginId: string, senderId: number | undefined,
  session: Pick<PluginActiveSession, "sessionId" | "projectPath"> | null, detached = false) {
  const sender = bridge.pluginViews.visibleViewForSender(senderId, detached);
  const loaded = bridge.plugins.getLoaded(pluginId);
  const view = loaded?.manifest.contributes?.views?.find(item => item.id === sender?.viewId);
  if (!session || !isLocalViewSession(session.sessionId)) throw new Error("PERMISSION_DENIED: no active local session");
  if (!sender || sender.pluginId !== pluginId || !loaded?.permissions.has("ui.view") || loaded.disposing ||
      !view || view.placement === "sidebar" || !bridge.pluginActiveInProject(pluginId, session.projectPath)) {
    throw new Error("PERMISSION_DENIED: expected an active work panel view");
  }
  const target = resolvePluginViewInstance(pluginViewScope(view), session);
  if ("error" in target || target.instance !== sender.instance || sender.owner?.sessionId !== session.sessionId ||
      (sender.context?.scope !== "global" && sender.context?.projectPath !== session.projectPath)) {
    throw new Error("PERMISSION_DENIED: stale view owner");
  }
  return { view, session, ref: `${pluginId}/${sender.viewId}` };
}

export function viewLayoutRequest(bridge: ViewBridge, pluginId: string, senderId: number | undefined, input: unknown,
  session: Pick<PluginActiveSession, "sessionId" | "projectPath"> | null) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_ARGUMENT: expected a layout request");
  const { mode, width } = input as Record<string, unknown>;
  if (mode !== "focus" && mode !== "split" && mode !== "exit" && mode !== "edit" && mode !== "trial") {
    throw new Error("INVALID_ARGUMENT: unsupported work panel layout");
  }
  if (width !== undefined && (mode !== "edit" || typeof width !== "number" || !Number.isFinite(width) || width <= 0)) {
    throw new Error("INVALID_ARGUMENT: expected a positive edit width");
  }
  const { view, ref } = visibleWorkPanelSender(bridge, pluginId, senderId, session);
  if (view.layout !== "focus") throw new Error("PERMISSION_DENIED: expected a focus view");
  return { ref, sessionId: session!.sessionId, mode, ...(typeof width === "number" ? { width } : {}) };
}
