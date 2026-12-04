import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { FsChatRefMatch, FsChatRefResolveResult } from "@asterdesk/shared";
import type { ChatRefTargetKind } from "./chat-ref-resolve";

/** An explicit user choice resolves one reference, not a project's identity or permissions. */
export function createSessionLinkRecovery(deps: {
  resolve: (ref: string, sessionId: string, only: ChatRefTargetKind) => Promise<FsChatRefMatch | null>;
  canPreviewExternal: (sessionId: string) => Promise<boolean>;
  chooseDirectory: (ref: string) => Promise<string | undefined>;
}) {
  const choices = new Map<string, string>();
  const pending = new Map<string, Promise<FsChatRefResolveResult>>();
  const relativeRef = (ref: string) => ref.length > 0 && ref.length <= 512
    && !ref.includes("\0") && !ref.includes(":") && !isAbsolute(ref)
    && !/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(ref)
    && !ref.split(/[\\/]/).includes("..");
  return async (
    ref: string,
    sessionId: string | undefined,
    interactive: boolean,
    only: ChatRefTargetKind = "file",
  ): Promise<FsChatRefResolveResult> => {
    ref = ref.trim().replace(/^@/, "").trim();
    if (ref.startsWith('"') && ref.endsWith('"')) ref = ref.slice(1, -1).trim();
    ref = ref.replace(/:\d+(?::\d+)?$/, "");
    const id = sessionId?.trim() ?? "";
    const key = JSON.stringify([id, ref]);
    const prior = choices.get(key);
    // A remembered absolute target must not silently rebase onto another root.
    if (prior) {
      if (!await deps.canPreviewExternal(id)) return { match: null };
      return { match: await deps.resolve(prior, id, only) };
    }
    const match = await deps.resolve(ref, id, only);
    if (match || !interactive || !id || !relativeRef(ref)) return { match };
    if (!await deps.canPreviewExternal(id)) return { match: null };
    const existing = pending.get(key);
    if (existing) return existing;
    const task = (async (): Promise<FsChatRefResolveResult> => {
      const selected = await deps.chooseDirectory(ref);
      if (!selected) return { match: null, cancelled: true };
      // Permission can change while the native picker is open.
      if (!await deps.canPreviewExternal(id)) return { match: null };
      try {
        const root = await realpath(selected);
        const target = await realpath(resolve(root, ref.replace(/[\\/]/g, sep)));
        const rel = relative(root, target);
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { match: null };
        const info = await stat(target);
        if (only === "directory" ? !info.isDirectory() : !info.isFile()) return { match: null };
        const found = await deps.resolve(target, id, only);
        if (!found) return { match: null };
        choices.set(key, target);
        if (choices.size > 256) choices.delete(choices.keys().next().value!);
        return { match: found };
      } catch { return { match: null }; }
    })();
    pending.set(key, task);
    try { return await task; } finally { pending.delete(key); }
  };
}
