import { pinyin } from "pinyin-pro";
import type { PluginSummary } from "@asterdesk/shared";

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}

function pinyinTokens(value: string): { full: string; initials: string } {
  return {
    full: normalizeSearchText(
      pinyin(value, { toneType: "none", type: "array" }).join(""),
    ),
    initials: normalizeSearchText(
      pinyin(value, {
        pattern: "first",
        toneType: "none",
        type: "array",
      }).join(""),
    ),
  };
}

/** One relevance scale for plugin panels and installed application names. */
export function launcherSearchScore(name: string, id: string, description: string, query: string): number {
  const needle = normalizeSearchText(query);
  if (!needle) return 0;
  const label = normalizeSearchText(name);
  const identity = normalizeSearchText(id);
  const romanized = pinyinTokens(name);
  if (label === needle || identity === needle) return 1;
  if (label.startsWith(needle) || identity.startsWith(needle)) return 2;
  if (romanized.full.startsWith(needle)) return 3;
  if (romanized.initials.startsWith(needle)) return 4;
  if (label.includes(needle) || identity.includes(needle)) return 5;
  if (romanized.full.includes(needle) || romanized.initials.includes(needle)) return 6;
  return normalizeSearchText(description).includes(needle) ? 7 : Number.POSITIVE_INFINITY;
}

export function isLaunchablePlugin(plugin: PluginSummary): boolean {
  return Boolean(
    plugin.enabled &&
    plugin.status === "ready" &&
    plugin.ui?.panel &&
    plugin.permissions.includes("ui.panel"),
  );
}

export function searchLaunchablePlugins(
  plugins: readonly PluginSummary[],
  query: string,
  recentIds?: readonly string[],
): PluginSummary[] {
  const recencyRank = new Map(recentIds?.map((id, index) => [id, index]) ?? []);
  return plugins
    .filter(isLaunchablePlugin)
    .map((plugin, index) => {
      const score = launcherSearchScore(plugin.name, plugin.id, plugin.description ?? "", query);
      return {
        plugin,
        score,
        index,
        recentRank: recencyRank.get(plugin.id) ?? recencyRank.size,
      };
    })
    .filter((candidate) => Number.isFinite(candidate.score))
    .sort(
      (left, right) =>
        left.score - right.score ||
        left.recentRank - right.recentRank ||
        left.plugin.name.localeCompare(right.plugin.name) ||
        left.index - right.index,
    )
    .map(({ plugin }) => plugin);
}
