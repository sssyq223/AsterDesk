import { matchLauncherTrigger, type LauncherAppEntry, type LauncherPayload, type PluginSummary } from "@asterdesk/shared";
import { isLaunchablePlugin, launcherSearchScore } from "./plugin-launcher-search.ts";

export type LauncherItem =
  | { kind: "plugin"; key: string; name: string; plugin: PluginSummary; trigger?: LauncherPayload }
  | { kind: "app"; key: string; name: string; app: LauncherAppEntry };

/** Namespaced keys prevent an application ID from shadowing a plugin ID. */
export function launcherItemKey(kind: LauncherItem["kind"], id: string): string {
  return `${kind}:${id}`;
}

export function searchLauncherItems(
  plugins: readonly PluginSummary[],
  apps: readonly LauncherAppEntry[],
  query: string,
  recentKeys: readonly string[],
  pinnedKeys: readonly string[],
): LauncherItem[] {
  const trimmedQuery = query.trim();
  const items: LauncherItem[] = [
    ...plugins.filter(isLaunchablePlugin).map((plugin): LauncherItem => {
      const trigger = plugin.launcherTriggers?.find((candidate) =>
        matchLauncherTrigger(candidate, trimmedQuery),
      );
      return {
        kind: "plugin",
        key: launcherItemKey("plugin", plugin.id),
        name: plugin.name,
        plugin,
        ...(trigger && trimmedQuery ? { trigger: { triggerId: trigger.id, payload: trimmedQuery } } : {}),
      };
    }),
    ...apps.map((app): LauncherItem => ({
      kind: "app", key: launcherItemKey("app", app.id), name: app.name, app,
    })),
  ];
  const recent = new Map(recentKeys.map((key, index) => [key, index]));
  const pinned = new Set(pinnedKeys);
  return items.map((item, index) => ({
    item, index,
    score: item.kind === "plugin"
      ? item.trigger
        ? 0
        : launcherSearchScore(item.name, item.plugin.id, item.plugin.description ?? "", query)
      : launcherSearchScore(item.name, item.app.id, item.app.executableName ?? "", query),
  })).filter(({ score }) => Number.isFinite(score)).sort((left, right) =>
    left.score - right.score ||
    Number(pinned.has(right.item.key)) - Number(pinned.has(left.item.key)) ||
    (recent.get(left.item.key) ?? recent.size) - (recent.get(right.item.key) ?? recent.size) ||
    left.item.name.localeCompare(right.item.name) || left.index - right.index,
  ).map(({ item }) => item);
}
