import { TASK_PROGRESS_PLUGIN_ID, type ActivationScope, type PluginSummary } from "@asterdesk/shared";
import type { HostProcess } from "./host-process";

/** The registry, not plugin code or a registered tool name, grants this capability. */
export async function readTaskProgressActivation(
  host: Pick<HostProcess, "call">,
): Promise<{ enabled: boolean; scope?: ActivationScope }> {
  const { plugins } = await host.call<{ plugins: PluginSummary[] }>("plugins.list");
  const plugin = plugins.find(item => item.id === TASK_PROGRESS_PLUGIN_ID &&
    item.bundled === true && item.source === "builtin");
  return { enabled: plugin?.enabled === true, scope: plugin?.scope };
}
