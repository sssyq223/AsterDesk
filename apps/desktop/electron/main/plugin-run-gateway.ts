import { parsePluginRun } from "./plugin-run-input";
import type { PluginRuns } from "./plugin-runs";
import type { PluginRunEvent } from "@asterdesk/plugin-sdk";

type Owner = object & { manifest: { id: string }; permissions: Set<string>; disposing?: boolean };
type Access = {
  current: () => boolean;
  revision: () => number;
  workspace: () => string | null;
  active: () => boolean;
  emit: (event: PluginRunEvent) => void;
};
const denied = (message: string): never => { throw Object.assign(new Error(message), { code: "PERMISSION_DENIED" }); };

/** The broker supplies every identity and live policy source, never the plugin payload. */
export function invokePluginRun(runs: PluginRuns, owner: Owner, raw: unknown, access: Access) {
  const input = parsePluginRun(raw);
  const revision = access.revision();
  const root = access.workspace();
  const assertCurrent = () => {
    if (!access.current() || owner.disposing || !owner.permissions.has("agent.run") || !access.active() || access.revision() !== revision || access.workspace() !== root) denied("Run owner or scope is no longer authorized");
    if ("modelKey" in input && input.tools?.length) {
      if (!owner.permissions.has("agent.run.project")) denied("Missing agent.run.project grant");
      const writes = input.tools.some(tool => tool === "Write" || tool === "Edit");
      if (writes && (input.permissionMode !== "acceptEdits" || input.scope?.readOnly === true || !owner.permissions.has("agent.run.project.write"))) denied("Project writes are not authorized");
    }
  };
  assertCurrent();
  if (!("modelKey" in input)) return runs.control(owner, input);
  return runs.start(owner, owner.manifest.id, input, root, assertCurrent, access.emit);
}
