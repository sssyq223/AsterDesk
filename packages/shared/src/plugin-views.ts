import type { PluginViewPlacement } from "./types/plugins.js";

type PlacedView = { placement?: PluginViewPlacement };

/** Dockable views, including legacy contributions with no declared placement. */
export function workPanelViews<T extends PlacedView>(views: readonly T[]): T[] {
  return views.filter((view) => view.placement !== "sidebar");
}

/** Full-page destinations in the host's display order. */
export function sidebarViews<T extends PlacedView>(views: readonly T[]): T[] {
  return views.filter((view) => view.placement === "sidebar");
}
