import type { BrowserTabDirectoryEntry, PluginViewScope, SessionSummary } from "@asterdesk/shared";
import { normalizeProjectPath } from "./sidebar-session-groups";
import type { WorkPanelTab } from "./work-panel-tabs";

/** Use only the addressed conversation, never merge retained session directories. */
export function pluginViewBrowserTabs(
  sessionId: string | undefined,
  state: {
    activeSessionId?: string;
    workPanelTabs: readonly WorkPanelTab[];
    workPanelContexts: Record<string, { tabs: readonly WorkPanelTab[] }>;
  },
): BrowserTabDirectoryEntry[] {
  if (!sessionId) return [];
  const tabs = sessionId === state.activeSessionId
    ? state.workPanelTabs
    : state.workPanelContexts[sessionId]?.tabs ?? [];
  return tabs
    .filter(tab => tab.kind === "plugin" && tab.resource === "pi.browser/browser")
    .map(tab => ({ tabId: tab.id, title: tab.title ?? "", url: tab.location ?? "" }));
}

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
