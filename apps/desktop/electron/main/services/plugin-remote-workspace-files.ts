import type { RemoteWorkspace } from "@asterdesk/shared";
import type { PluginRemoteFilesRead } from "../plugin-remote-files";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { remoteWorkspaceFor } from "../workspace-roots";

function unavailable(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Bind plugin reads to an existing project and paired transport, never a caller-selected root. */
export function createRemoteWorkspaceFilesReader(dependencies = {
  binding: remoteWorkspaceFor,
  transport: getActiveRemoteHostsBoot,
}): PluginRemoteFilesRead {
  return async ({ workspacePath, ...request }) => {
    const binding: RemoteWorkspace | undefined = dependencies.binding(workspacePath);
    if (!binding) throw unavailable("WORKSPACE_CHANGED", "Remote workspace binding is unavailable");
    const { hostKey, path } = binding;
    const transport = dependencies.transport();
    if (!transport) throw unavailable("UNSUPPORTED", "Remote workspace transport is unavailable");
    const result = await transport.readWorkspacePluginFiles(hostKey, {
      ...request,
      path,
    });
    const current = dependencies.binding(workspacePath);
    if (dependencies.transport() !== transport || !current ||
        current.hostKey !== hostKey || current.path !== path) {
      throw unavailable("WORKSPACE_CHANGED", "Remote workspace binding changed during read");
    }
    return result;
  };
}
