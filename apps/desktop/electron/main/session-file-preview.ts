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

/** Only an explicit absolute regular file; no basename search, devices or URLs. */
export async function externalPreviewTarget(path: string): Promise<{
  path: string;
  root: string;
} | null> {
  const raw = path.trim();
  if (!isAbsolute(raw) || /^(?:\\\\[.?]\\|\/\/[^/])/.test(raw)) return null;
  try {
    const canonical = await realpath(raw);
    if (!(await stat(canonical)).isFile()) return null;
    return { path: canonical, root: dirname(canonical) };
  } catch {
    return null;
  }
}
