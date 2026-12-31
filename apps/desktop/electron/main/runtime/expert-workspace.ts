import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeniedFsPath, isFsPathInScope, parseFsPolicy } from "@asterdesk/plugin-sdk";

const MAX_BYTES = 1024 * 1024;
export type ExpertWorkspace = { root: string; read: unknown };
type Access = { root: string; scope: string[]; protectedRoots: string[] };

function protectedPath(path: string, roots: string[]) {
  return roots.some(root => {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  });
}

/** The host has checked the live grant. Accept only an explicit standing workspace scope. */
export async function workspaceAccess(workspace?: ExpertWorkspace, protectedPaths?: () => readonly string[]): Promise<Access | undefined> {
  if (!workspace || !protectedPaths) return;
  const { root, read } = workspace;
  const policy = parseFsPolicy({ read });
  const rule = policy.policy?.read;
  if (!policy.ok || !rule?.scope.length || rule.root !== "workspace" || typeof root !== "string" ||
    !isAbsolute(root) || /^[\\/]{2}/.test(root) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(root))) return;
  try {
    const paths = protectedPaths();
    if (!paths.length || !paths.every(isAbsolute)) return;
    const protectedRoots = await Promise.all(paths.map(path => realpath(path)));
    const canonical = await realpath(root);
    if (!(await lstat(root)).isDirectory() || relative(resolve(root), canonical) || protectedPath(canonical, protectedRoots)) return;
    return { root: canonical, scope: rule.scope, protectedRoots };
  } catch {
    // An unavailable root or an unresolved protection boundary grants no access.
    return;
  }
}

function denied(): never { throw new Error("Expert workspace read denied"); }

async function inspect(access: Access, parts: string[]) {
  let path = access.root;
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) denied();
  for (const part of parts) {
    path = join(path, part);
    if (protectedPath(path, access.protectedRoots) || (await lstat(path)).isSymbolicLink()) denied();
  }
  const file = await realpath(path);
  const rel = relative(access.root, file);
  if (relative(path, file) || protectedPath(file, access.protectedRoots) || isDeniedFsPath(rel) || !isFsPathInScope(rel, access.scope)) denied();
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_BYTES) denied();
  return { file, stat };
}

export async function readWorkspaceFile(access: Access, input: unknown): Promise<string | null> {
  if (typeof input !== "string" || input.length > 4096 || /[:\0]/.test(input)) denied();
  const parts = input.replaceAll("\\", "/").split("/");
  if (parts.some(part => !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) denied();
  const rel = parts.join("/");
  if (isDeniedFsPath(rel) || !isFsPathInScope(rel, access.scope)) denied();
  const result = await inspect(access, parts).catch(error => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!result) return null;
  const { file, stat } = result;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // Pin the checked file, cap actual bytes even if it grows, and reject path swaps.
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile()) denied();
    const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
    let length = 0;
    while (length <= MAX_BYTES) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_BYTES) denied();
    const checked = await inspect(access, parts);
    if (checked.stat.dev !== opened.dev || checked.stat.ino !== opened.ino) denied();
    return buffer.toString("utf8", 0, length);
  } finally {
    await handle.close();
  }
}
