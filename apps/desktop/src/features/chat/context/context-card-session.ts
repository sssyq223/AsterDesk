import { isActiveInProject, normalizeProjectPath, type PluginSummary } from "@asterdesk/shared";
import type { AppState } from "../../../stores/app-state";

/** The retained pane can still belong to the previous conversation during a switch. */
export function selectContextCardSession(state: AppState) {
  const id = state.activeSessionId;
  if (!state.ready || state.page !== "chat" || !id || state.selectingSessionId ||
    (state.retainedSessionIds[0] ?? id) !== id || /^(remote|native-pi|remote-project):/.test(id)) return;
  const session = state.sessions.find(candidate => candidate.id === id);
  if (!session || (session.source ?? "desktop") !== "desktop" || session.sideAskParent ||
    session.projectPath?.startsWith("remote-project:")) return;
  const project = normalizeProjectPath(session.projectPath);
  const workspace = normalizeProjectPath(state.workspace?.path);
  if (project && workspace && project.toLowerCase() !== workspace.toLowerCase()) return;
  return session;
}

export function isContextCardPlugin(plugin: PluginSummary, projectPath?: string) {
  return plugin.hasContextCards === true && plugin.status === "ready" && isActiveInProject(plugin, projectPath);
}
