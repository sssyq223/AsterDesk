import type { PluginViewScope, SessionSummary } from "@asterdesk/shared";
import { normalizeProjectPath } from "./sidebar-session-groups";

/** Renderer lifecycle identity only. Main resolves the instance from the session
 * id; a project path must never travel in a view IPC request. */
export function pluginViewPageKey(
  scope: PluginViewScope = "global",
  sessionId: string | undefined,
  state: { sessions: readonly SessionSummary[]; workspace?: { path: string } | null },
): string | null {
  if (scope === "global") return "global";
  const session = sessionId ? state.sessions.find(row => row.id === sessionId) : undefined;
  if (sessionId && (!session || sessionId.startsWith("remote:") || (session.source ?? "desktop") !== "desktop")) {
    return null;
  }
  if (scope === "session") {
    // Moving a conversation releases its guest even though its id stays stable.
    return session ? JSON.stringify([scope, session.id, normalizeProjectPath(session.projectPath)]) : null;
  }
  // A temporary chat has no project, even during a workspace transition.
  const project = normalizeProjectPath(session ? session.projectPath : state.workspace?.path);
  return project ? `project:${project}` : null;
}
