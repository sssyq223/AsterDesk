import { isActiveInProject, type ActivationScope } from "@asterdesk/shared";
import type { PluginObservedSessionEvents } from "@asterdesk/plugin-sdk";

/** A missing binding or a missing plugin record is not a global grant. */
export function sessionObservationScope(
  projects: ReadonlyMap<string, string | null>,
  scopes: ReadonlyMap<string, ActivationScope>,
) {
  return (pluginId: string, sessionId: string): boolean => {
    const scope = scopes.get(pluginId);
    const project = projects.get(sessionId);
    return !!scope && project !== undefined && isActiveInProject({ enabled: true, scope }, project);
  };
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Only these identifiers cross the process boundary, even for a wider internal payload. */
export function observedSessionPayload(event: keyof PluginObservedSessionEvents, input: unknown) {
  if (!input || typeof input !== "object") return null;
  const { sessionId, turnId, messageId } = input as Record<string, unknown>;
  if (!identifier(sessionId) || !identifier(turnId)) return null;
  if (event === "session:turnStarted") return { sessionId, turnId };
  return identifier(messageId) ? { sessionId, turnId, messageId } : null;
}
