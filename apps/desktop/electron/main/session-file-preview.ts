import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

export type PreviewHostCall = (method: string) => Promise<unknown>;

/** Metadata only: never hydrate conversation history just to open a file.
 * Do not cache this decision: a permission change must affect the next read.
 */
export async function canPreviewExternalFile(
  call: PreviewHostCall,
  sessionId: string | undefined,
): Promise<boolean> {
  if (!sessionId?.trim()) return false;
  try {
    const result = await call("session.list") as {
      sessions?: { id: string; permissionMode?: string }[];
    };
    const session = result.sessions?.find(entry => entry.id === sessionId);
    if (!session) return false;
    if (session.permissionMode === "auto") return true;
    if (session.permissionMode !== "inherit") return false;
    const settings = await call("settings.get") as { defaultPermissionMode?: string };
    return settings.defaultPermissionMode === "auto";
  } catch {
    return false;
  }
}

/** Checkpoints belong to a session, not the mutable window workspace. Only the
 * host-owned, single-file Plan/Goal namespace uses this resolution path. */
export async function planPreviewRoot(
  call: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  path: string,
  sessionId: string | undefined,
): Promise<string | null> {
  if (!sessionId || !/^\.pi\/(?:plan|goal)\/[^/\\]+\.md$/.test(path)) return null;
  const result = await call("session.list") as {
    sessions: { id: string; projectPath?: string | null }[];
  };
  const session = result.sessions.find(entry => entry.id === sessionId);
  if (!session) throw new Error("plan preview session not found");
  if (session.projectPath) return session.projectPath;
  const scratch = await call("session.getScratchPath", { sessionId }) as { path?: string };
  if (!scratch.path) throw new Error("plan preview workspace unavailable");
  return scratch.path;
}

/** Only an explicit absolute regular file; no basename search, devices or URLs.
 * `only: "directory"` is for "show in folder", which legitimately points at a
 * folder rather than readable content. */
export async function externalPreviewTarget(
  path: string,
  only: "file" | "directory" = "file",
): Promise<{
  path: string;
  root: string;
} | null> {
  const raw = path.trim();
  if (!isAbsolute(raw) || /^(?:\\\\[.?]\\|\/\/[^/])/.test(raw)) return null;
  try {
    const canonical = await realpath(raw);
    const info = await stat(canonical);
    const ok = only === "directory" ? info.isDirectory() : info.isFile();
    if (!ok) return null;
    return { path: canonical, root: dirname(canonical) };
  } catch {
    return null;
  }
}
