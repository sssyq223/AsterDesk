import { readdirSync, realpathSync, statSync } from "node:fs";
import { relative } from "node:path";
import { previewFile, resolveRealPathWithinRoot } from "@asterdesk/host-runtime";
import { isDeniedFsPath, isFsPathInScope, normalizeFsPath, PLUGIN_FS_LIST_MAX_ENTRIES, type PluginFsRule } from "@asterdesk/plugin-sdk";
import * as Value from "typebox/value";
import { WorkspacePluginFilesResultSchema,
  type WorkspacePluginFilesRequest, type WorkspacePluginFilesResult } from "@asterdesk/shared";
import type { PluginFsReadOptions } from "@asterdesk/plugin-sdk";

export type PluginRemoteFilesRequest = Omit<WorkspacePluginFilesRequest, "path"> & { workspacePath: string };
export type PluginRemoteFilesRead = (request: PluginRemoteFilesRequest) => Promise<unknown>;

const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
export function pluginFsReadOptions(value: unknown): PluginFsReadOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    !("workspacePath" in value) || typeof value.workspacePath !== "string") {
    throw failure("INVALID_ARGUMENT", "options must contain a string workspacePath");
  }
  return { workspacePath: value.workspacePath };
}
export function assertLocalPluginRoot(root: string | null): void {
  if (root?.startsWith("remote-project:")) {
    throw failure("UNSUPPORTED", "This file operation does not support remote workspaces");
  }
}

/** Keep remote file admission and validation outside the plugin lifecycle orchestrator. */
export async function readRemotePluginFiles(context: {
  workspacePath: string | null;
  currentWorkspacePath: () => string | null;
  isActive: () => boolean;
  scope: readonly string[];
  assertCurrent: () => void;
  read?: PluginRemoteFilesRead;
  audit: (entry: Record<string, unknown>) => void;
}, operation: "list" | "preview", ref: string, options?: PluginFsReadOptions): Promise<WorkspacePluginFilesResult | null> {
  const root = context.workspacePath;
  context.assertCurrent();
  const validated = pluginFsReadOptions(options);
  if (validated && validated.workspacePath !== root) throw failure("WORKSPACE_CHANGED", "The file view's workspace has changed");
  if (!root?.startsWith("remote-project:")) return null;
  const api = operation === "list" ? "fs.list" : "fs.readPreview";
  try {
    if (typeof ref !== "string" || /[\u0000-\u001f]/.test(ref) || /^(?:[\\/]|[a-zA-Z]:)/.test(ref)) {
      throw failure("INVALID_ARGUMENT", "Remote plugin paths must be root-relative");
    }
    const parts = ref.replaceAll("\\", "/").split("/").filter(part => part && part !== ".");
    if (parts.includes("..")) throw failure("INVALID_ARGUMENT", "Remote plugin paths must stay inside the workspace");
    const normalizedRef = parts.join("/");
    if (!context.read) throw failure("UNSUPPORTED", "Remote plugin file access is unavailable; upgrade Desktop and pi-host");
    const result = await context.read({ workspacePath: root, operation, ref: normalizedRef, scope: [...context.scope] });
    if (!context.isActive()) throw failure("PLUGIN_UNLOADED", "The plugin was unloaded during the file request");
    if (context.currentWorkspacePath() !== root) throw failure("WORKSPACE_CHANGED", "The file view's workspace has changed");
    context.assertCurrent();
    if (!Value.Check(WorkspacePluginFilesResultSchema, result)
      || (operation === "list") !== (result.kind === "list")) {
      throw failure("INVALID_RESPONSE", "Remote Host returned an invalid plugin file response");
    }
    if (result.kind === "list") {
      for (const entry of result.entries) {
        const expected = normalizedRef ? `${normalizedRef}/${entry.name}` : entry.name;
        if (/[\\/\u0000-\u001f]/.test(entry.name) || [".", ".."].includes(entry.name) || entry.path !== expected) {
          throw failure("INVALID_RESPONSE", "Remote Host returned an invalid directory entry");
        }
      }
    }
    context.audit({ api, ok: true, path: normalizedRef, remote: true, ts: Date.now() });
    return result;
  } catch (error) {
    const record = error as { code?: string; errorCode?: string };
    context.assertCurrent();
    context.audit({ api, ok: false, path: ref, remote: true, errorCode: record.errorCode ?? record.code ?? "UNKNOWN", ts: Date.now() });
    throw error;
  }
}


type FileReadContext = Parameters<typeof readRemotePluginFiles>[0] & { rule: PluginFsRule };

/** Shared local/remote read flow; the runtime owns identity and policy checkpoints. */
export function createPluginFileReads(deps: {
  prepare: () => FileReadContext;
  resolve: (path: string) => Promise<{ full: string; rel: string }>;
  isProtected: (path: string) => boolean;
}) {
  return {
    readPreview: async (path: string, options?: PluginFsReadOptions) => {
      const context = deps.prepare();
      const remote = await readRemotePluginFiles(context, "preview", path, options);
      context.assertCurrent();
      if (remote && remote.kind !== "list") return remote;
      const { full, rel } = await deps.resolve(path);
      context.assertCurrent();
      if (!statSync(full).isFile()) throw failure("INVALID_ARGUMENT", "only files can be previewed");
      const preview = await previewFile(full, rel);
      context.assertCurrent();
      context.audit({ api: "fs.readPreview", ok: true, ts: Date.now(), path: rel,
        data: { kind: preview.kind, size: preview.size } });
      return preview;
    },
    list: async (path: string, options?: PluginFsReadOptions) => {
      const context = deps.prepare();
      const remote = await readRemotePluginFiles(context, "list", path, options);
      context.assertCurrent();
      if (remote?.kind === "list") return remote.entries;
      const root = context.workspacePath;
      if (!root) throw failure("NOT_FOUND", "No workspace is open");
      const rel = normalizeFsPath(String(path ?? ""));
      if (rel.split("/").includes("..")) throw failure("INVALID_ARGUMENT", "path must stay inside the root");
      const dir = await resolveRealPathWithinRoot(root, rel || ".");
      context.assertCurrent();
      if (!dir) throw failure("INVALID_ARGUMENT", "path must stay inside the root");
      if (deps.isProtected(dir) || isDeniedFsPath(rel)) throw failure("PERMISSION_DENIED", "path is protected");
      let names: string[];
      try { names = readdirSync(dir); }
      catch { throw failure("NOT_FOUND", `cannot list ${rel || "."}`); }
      const base = realpathSync(root);
      const entries: Array<{ name: string; path: string; isDirectory: boolean; size?: number; mtimeMs?: number }> = [];
      for (const name of names.sort()) {
        if (entries.length >= PLUGIN_FS_LIST_MAX_ENTRIES) break;
        const childRel = rel ? `${rel}/${name}` : name;
        if (isDeniedFsPath(childRel)) continue;
        const full = await resolveRealPathWithinRoot(root, childRel);
        context.assertCurrent();
        if (!full || deps.isProtected(full)) continue;
        const canonicalRel = normalizeFsPath(relative(base, full));
        if (isDeniedFsPath(canonicalRel)) continue;
        let st: ReturnType<typeof statSync>;
        try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) {
          if ([".git", "node_modules", ".venv", "__pycache__"].includes(name)) continue;
          entries.push({ name, path: childRel, isDirectory: true });
        } else if (context.rule.root === "userSelected" ||
          (isFsPathInScope(childRel, context.rule.scope) && isFsPathInScope(canonicalRel, context.rule.scope))) {
          entries.push({ name, path: childRel, isDirectory: false, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      context.assertCurrent();
      context.audit({ api: "fs.list", ok: true, ts: Date.now(), path: rel, data: { entries: entries.length } });
      return entries;
    },
  };
}
