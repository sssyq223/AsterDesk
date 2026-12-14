import { isActiveInProject, type PluginSummary } from "@asterdesk/shared";

export function teamToolsAvailable(plugins: readonly PluginSummary[], projectPath?: string | null): boolean {
  return plugins.some(plugin => plugin.id === "pi.session-orchestrator" &&
    plugin.status === "ready" && isActiveInProject(plugin, projectPath));
}
