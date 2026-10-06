import {
  isActiveInProject,
  type ActivationScope,
} from "@asterdesk/shared";

type PluginScopeRecord = {
  id?: string;
  scope?: ActivationScope;
};

/** Synchronous activation-scope cache used by session and tool hot paths. */
export class PluginScopeCache {
  constructor(private readonly scopes: Map<string, ActivationScope>) {}

  remember(list: PluginScopeRecord[]): void {
    this.scopes.clear();
    for (const plugin of list) {
      if (typeof plugin?.id === "string" && plugin.scope) {
        this.scopes.set(plugin.id, plugin.scope);
      }
    }
  }

  activeInProject(
    pluginId: string,
    projectPath: string | null | undefined,
  ): boolean {
    const scope = this.scopes.get(pluginId);
    if (!scope) return true;
    return isActiveInProject({ enabled: true, scope }, projectPath);
  }
}
