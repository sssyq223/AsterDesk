import type { PluginViewScope } from "@asterdesk/shared";

/** Main-only identity. Never put a session id or workspace path in the guest URL. */
export type PluginViewContext =
  | { scope: "global" }
  | { scope: "project"; projectPath: string }
  | { scope: "session"; sessionId: string; projectPath: string | null };

export type PluginViewInstance = { instance?: string; context: PluginViewContext };
export type RemovedViewContext = { sessionId: string } | { projectPath: string };

export function pluginViewScope(view: { scope?: unknown }): PluginViewScope {
  return view.scope === "project" || view.scope === "session" ? view.scope : "global";
}

/** Match the shell's project identity without changing the path used for activation. */
function projectIdentity(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, "")
    .replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
}

export function isLocalViewSession(id: string): boolean {
  return !!id && !id.startsWith("remote:") && !id.startsWith("native-pi:");
}

export function resolvePluginViewInstance(
  scope: PluginViewScope,
  current: { sessionId?: string | null; projectPath?: string | null },
): PluginViewInstance | { error: string } {
  if (scope === "global") return { context: { scope } };
  const sessionId = current.sessionId?.trim() ?? "";
  const projectPath = current.projectPath?.trim() || null;
  if ((scope === "session" || sessionId) && !isLocalViewSession(sessionId)) {
    return { error: "INVALID_ARGUMENT: view needs a local conversation" };
  }
  if (scope === "session") {
    return { instance: `session:${sessionId}`, context: { scope, projectPath, sessionId } };
  }
  if (!projectPath) return { error: "INVALID_ARGUMENT: project view needs an open project" };
  return { instance: `project:${projectIdentity(projectPath)}`, context: { scope, projectPath } };
}

export function pluginViewContextGone(context: PluginViewContext | undefined, gone: RemovedViewContext): boolean {
  if (!context || context.scope === "global") return false;
  if ("sessionId" in gone) return context.scope === "session" && context.sessionId === gone.sessionId;
  return !!context.projectPath && projectIdentity(context.projectPath) === projectIdentity(gone.projectPath);
}
