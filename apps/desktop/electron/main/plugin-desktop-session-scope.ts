import type { HostProcess } from "./host-process";

/** Separate from the live runtime's filesystem workspace cache. */
export type DesktopSessionScopeServices = {
  pluginActiveInProject?: (pluginId: string, projectPath: string | null) => boolean;
  resolveSessionProjectPath?: (sessionId: string) => Promise<string | null>;
  resolveSessionProjectPaths?: () => Promise<ReadonlyMap<string, string | null>>;
};

const TARGETED_SESSION_READS = new Set([
  "session/get",
  "session/listRevisions",
  "session/getScratchPath",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function targetId(operation: string, args: readonly unknown[]): string | undefined {
  const first = args[0];
  // Match the IPC handlers exactly; an unrelated id field cannot authorize a read.
  const raw = operation === "session/get"
    ? (typeof first === "string" ? first : record(first)?.id)
    : record(first)?.sessionId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function scopeDenied(): Error {
  // No target existence, project path, transcript, or backend error in this message.
  return Object.assign(new Error("Session read is outside this plugin's activation scope"), {
    code: "PERMISSION_DENIED",
  });
}

/** Resolve cold and live sessions alike from Host metadata, never from the UI. */
export function createPluginSessionProjectResolver(getHost: () => Pick<HostProcess, "call"> | null) {
  return async (sessionId: string): Promise<string | null> => {
    const host = getHost();
    if (!host) throw scopeDenied();
    const result = await host.call<{ session?: { id?: string; projectPath?: string | null } | null }>(
      "session.get", { id: sessionId, summaryOnly: true },
    );
    if (getHost() !== host) throw scopeDenied();
    const session = result?.session;
    if (!session) return null;
    if (session.id !== sessionId) throw scopeDenied();
    return typeof session.projectPath === "string" ? session.projectPath.trim() || null : null;
  };
}

/** Resolve list membership in one durable Host snapshot, not serial session reads. */
export function createPluginSessionProjectPathsResolver(getHost: () => Pick<HostProcess, "call"> | null) {
  return async (): Promise<ReadonlyMap<string, string | null>> => {
    const host = getHost();
    if (!host) throw scopeDenied();
    const result = await host.call<unknown>("session.list");
    if (getHost() !== host) throw scopeDenied();
    const sessions = record(result)?.sessions;
    if (!Array.isArray(sessions)) throw scopeDenied();
    const paths = new Map<string, string | null>();
    for (const value of sessions) {
      const session = record(value);
      const id = session?.id;
      const path = session?.projectPath;
      if (typeof id !== "string" || !id.trim() || paths.has(id)
        || (path !== undefined && path !== null && typeof path !== "string")) {
        throw scopeDenied();
      }
      paths.set(id, typeof path === "string" ? path.trim() || null : null);
    }
    return paths;
  };
}
/**
 * Only the reviewed session reads are scoped here. Mutations, external import
 * scans and other desktop capabilities keep their existing controller policy.
 * Recheck after every await: scope edits and tool cancellation must take effect
 * before dispatch and before a pending result crosses the plugin boundary.
 */
export async function invokeDesktopSessionRead(
  pluginId: string,
  operation: string,
  args: readonly unknown[],
  services: () => DesktopSessionScopeServices,
  checkpoint: () => void,
  invoke: () => Promise<unknown>,
): Promise<unknown> {
  if (operation !== "session/list" && !TARGETED_SESSION_READS.has(operation)) return invoke();

  const unrestricted = () => services().pluginActiveInProject?.(pluginId, null) ?? true;
  const allowed = (projectPath: string | null) =>
    services().pluginActiveInProject?.(pluginId, projectPath) ?? true;
  const projectFor = async (id: string | undefined) => {
    const resolveProject = services().resolveSessionProjectPath;
    if (!id || !resolveProject) throw scopeDenied();
    let path: string | null;
    try {
      path = await resolveProject(id);
    } catch {
      checkpoint();
      throw scopeDenied();
    }
    checkpoint();
    return path;
  };
  const assertTarget = async () => {
    checkpoint();
    if (unrestricted()) return;
    const path = await projectFor(targetId(operation, args));
    if (!allowed(path)) throw scopeDenied();
  };

  if (operation !== "session/list") await assertTarget();
  checkpoint();
  let result: unknown;
  try {
    result = await invoke();
  } catch (error) {
    // A scope change must not turn a backend error into a foreign-session oracle.
    if (operation !== "session/list") await assertTarget();
    checkpoint();
    throw error;
  }
  checkpoint();
  if (operation !== "session/list") {
    await assertTarget();
    return result;
  }
  if (unrestricted()) return result;
  const envelope = record(result);
  if (!Array.isArray(envelope?.sessions)) throw scopeDenied();
  const resolveProjects = services().resolveSessionProjectPaths;
  if (!resolveProjects) throw scopeDenied();
  let paths: ReadonlyMap<string, string | null>;
  try {
    paths = await resolveProjects();
  } catch {
    checkpoint();
    throw scopeDenied();
  }
  checkpoint();
  if (unrestricted()) return result;
  // No await between the durable snapshot and filtering against current scope.
  return { ...envelope, sessions: envelope.sessions.filter((session) => {
    const id = record(session)?.id;
    return typeof id === "string" && paths.has(id) && allowed(paths.get(id) ?? null);
  }) };
}
