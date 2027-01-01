import type { Principal } from "@asterdesk/agent-host";
import type { AgentPromptRequest } from "@asterdesk/shared";

// Main-only identity: serialized owner/principal fields cannot carry this trust.
const remoteOwnerInputs = new WeakMap<AgentPromptRequest, "remote-owner">();

/** Called only by the authenticated AgentHost runtime adapter. Desktop/plugin
 * owner principals have no connection identity and must remain unmarked. */
export function markRemoteOwnerInput(request: AgentPromptRequest, principal: Principal): void {
  if (principal.roles.includes("owner") &&
      typeof principal.connectionId === "string" && principal.connectionId.trim() &&
      request.sessionMessageId === undefined && !request.content.trimStart().startsWith("/")) {
    remoteOwnerInputs.set(request, "remote-owner");
  }
}

export function remoteOwnerInputOrigin(request: AgentPromptRequest): "remote-owner" | undefined {
  return remoteOwnerInputs.get(request);
}
