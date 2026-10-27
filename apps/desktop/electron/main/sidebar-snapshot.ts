import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isSidebarSnapshot, type SidebarSnapshot } from "@asterdesk/shared";

let current: SidebarSnapshot | null = null;
let pending = Promise.resolve();
let directory: string | null = null;
/** Tests/embedders inject their isolated profile directory before publishing. */
export function configureSidebarSnapshot(path: string): void { directory = path; current = null; }
async function storageDirectory(): Promise<string | null> {
  if (!directory && process.versions.electron) {
    const { app } = await import("electron");
    directory = app.getPath("userData");
  }
  return directory;
}
export async function readSidebarSnapshot(): Promise<SidebarSnapshot | null> {
  if (current) return current;
  try {
    const dir = await storageDirectory();
    if (!dir) return null;
    const saved: unknown = JSON.parse(await readFile(join(dir, "sidebar-view-v1.json"), "utf8"));
    if (isSidebarSnapshot(saved)) current ??= saved;
  } catch { /* First launch has no published view yet. */ }
  return current;
}
export async function publishSidebarSnapshot(input: unknown): Promise<void> {
  if (!isSidebarSnapshot(input)) throw new Error("Invalid sidebar snapshot");
  // The renderer uses normalized workspace paths as group keys. Never send them to phones.
  const snapshot: SidebarSnapshot = { ...input, projects: input.projects.map(project => ({ ...project,
    key: createHash("sha256").update(project.key).digest("hex"),
  })) };
  const dir = await storageDirectory();
  if (!dir) throw new Error("Sidebar profile directory is not configured");
  current = snapshot;
  const write = async () => {
    await mkdir(dir, { recursive: true });
    const target = join(dir, "sidebar-view-v1.json");
    await writeFile(target + ".tmp", JSON.stringify(snapshot), "utf8");
    await rename(target + ".tmp", target);
  };
  pending = pending.catch(() => {}).then(write);
  await pending;
}
