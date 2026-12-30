import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { HostProcess } from "../host-process";
import type { VisibleSession } from "./visible-session";

type Dependencies = {
  dataDir: string;
  getHost: () => Pick<HostProcess, "call" | "isAvailable"> | null;
  pluginSession: Pick<VisibleSession, "snapshot" | "getActive">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null) => boolean;
};
type SessionDirectory = { sessionId: string; projectPath: string | null; path: string };
type Summary = { id: string; projectPath?: string | null };

async function isDirectory(path: string) {
  try {
    const entry = await lstat(path);
    return !entry.isSymbolicLink() && entry.isDirectory();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

/** Uses the main-window selection, never the live tool/session binding cache. */
export function createPluginSessionDirectory({ dataDir, getHost, pluginSession, pluginActiveInProject }: Dependencies) {
  return async (pluginId: string): Promise<SessionDirectory | null> => {
    const target = pluginSession.snapshot();
    const host = getHost();
    if (!target || !host?.isAvailable()) return null;
    const { sessionId } = target;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(sessionId)) return null;
    let projectPath: string | null | undefined;
    // Snapshot identity also rejects A -> B -> A and renderer republications.
    const current = () => pluginSession.snapshot() === target && getHost() === host && host.isAvailable() &&
      (projectPath === undefined || pluginActiveInProject(pluginId, projectPath));
    if (!current() || await pluginSession.getActive(pluginId) !== target || !current()) return null;
    const project = async () => {
      const { session } = await host.call<{ session?: Summary | null }>("session.get", { id: sessionId, summaryOnly: true });
      if (!current() || session?.id !== sessionId ||
          (session.projectPath != null && (typeof session.projectPath !== "string" || session.projectPath.startsWith("remote-project:")))) return undefined;
      return session.projectPath ?? null;
    };
    projectPath = await project();
    if (projectPath === undefined || !current()) return null;
    const { path } = await host.call<{ path: string | null }>(
      "session.ensureScratchDirectory", { sessionId, projectPath }, 5_000,
    );
    const parent = join(dataDir, "scratch");
    if (!current() || typeof path !== "string" || !isAbsolute(path) || relative(parent, path) !== sessionId) return null;
    if (!await isDirectory(parent) || !current() || !await isDirectory(path) || !current()) return null;
    // A session can be moved or deleted without a UI selection publication.
    if (await project() !== projectPath || !current()) return null;
    return { sessionId, projectPath, path };
  };
}
