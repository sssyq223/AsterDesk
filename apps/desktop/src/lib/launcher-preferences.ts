import { loadPluginLaunchHistory, rememberPluginLaunch } from "./plugin-launcher-history.ts";
import type { LauncherItem } from "./launcher-items";

export type LauncherPreferences = {
  version: 1;
  pinnedKeys: string[];
  recent: { key: string; usedAt: number }[];
};

const KEY = "pi.desktop.launcherPreferences.v1";
const MAX_RECENT = 48;
const MAX_PINS = 128;

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^(app|plugin):.+/.test(value) && value.length <= 1024;
}

function emptyPreferences(): LauncherPreferences {
  return { version: 1, pinnedKeys: [], recent: [] };
}

export function loadLauncherPreferences(): LauncherPreferences {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(KEY) ?? "null");
    if (!parsed || typeof parsed !== "object" || !("version" in parsed) || parsed.version !== 1) {
      return emptyPreferences();
    }
    const pins = "pinnedKeys" in parsed && Array.isArray(parsed.pinnedKeys) ? parsed.pinnedKeys : [];
    const recent = "recent" in parsed && Array.isArray(parsed.recent) ? parsed.recent : [];
    const seen = new Set<string>();
    return {
      version: 1,
      pinnedKeys: [...new Set(pins.filter(validKey))].slice(0, MAX_PINS),
      recent: recent.filter((row): row is { key: string; usedAt: number } =>
        row !== null && typeof row === "object" && "key" in row && validKey(row.key) &&
        "usedAt" in row && typeof row.usedAt === "number" && Number.isFinite(row.usedAt) && row.usedAt >= 0,
      ).sort((left, right) => right.usedAt - left.usedAt).filter((row) => {
        if (seen.has(row.key)) return false;
        seen.add(row.key);
        return true;
      }).slice(0, MAX_RECENT),
    };
  } catch { return emptyPreferences(); }
}

function save(preferences: LauncherPreferences): LauncherPreferences {
  try { storage()?.setItem(KEY, JSON.stringify(preferences)); } catch {
    // Device-local presentation state is best effort; launching must still work.
  }
  return preferences;
}

/** Merge old plugin recency without rewriting or deleting its persisted data. */
export function launcherRecentKeys(preferences: LauncherPreferences): string[] {
  const rows = [
    ...preferences.recent,
    ...loadPluginLaunchHistory().map(({ id, usedAt }) => ({ key: `plugin:${id}`, usedAt })),
  ].sort((left, right) => right.usedAt - left.usedAt);
  return [...new Set(rows.map(({ key }) => key))];
}

/** Called only after the host confirms a successful open. */
export function rememberLauncherItem(item: LauncherItem, current?: LauncherPreferences): LauncherPreferences {
  if (item.kind === "plugin") rememberPluginLaunch(item.plugin.id);
  const preferences = current ?? loadLauncherPreferences();
  return save({ ...preferences, recent: [
    { key: item.key, usedAt: Date.now() },
    ...preferences.recent.filter(({ key }) => key !== item.key),
  ].slice(0, MAX_RECENT) });
}

export function toggleLauncherPin(key: string, current?: LauncherPreferences): LauncherPreferences {
  const preferences = current ?? loadLauncherPreferences();
  if (!validKey(key)) return preferences;
  const pinnedKeys = preferences.pinnedKeys.includes(key)
    ? preferences.pinnedKeys.filter((entry) => entry !== key)
    : [key, ...preferences.pinnedKeys].slice(0, MAX_PINS);
  return save({ ...preferences, pinnedKeys });
}
