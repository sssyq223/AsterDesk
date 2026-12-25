import type { PluginRuntime } from "./plugin-runtime";

type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;

// A scope change need not reload the child. Switching away and back must not
// revive an older snapshot. Weak keys avoid retaining disposed processes.
const scopeVersions = new WeakMap<Loaded, number>();
export const scopeVersion = (plugin: Loaded) => scopeVersions.get(plugin) ?? 0;
export function invalidatePluginSessionScope(plugin: Loaded | undefined): void {
  if (plugin) scopeVersions.set(plugin, scopeVersion(plugin) + 1);
}
