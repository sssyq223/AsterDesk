import type { RecentProject } from "@asterdesk/shared";
export type { RecentProject } from "@asterdesk/shared";

const KEY = "pi.desktop.recentProjects";
const MAX = 24;
let persistProjects: ((projects: RecentProject[]) => void) | undefined;
export function configureRecentProjectPersistence(save: (projects: RecentProject[]) => void): void {
  persistProjects = save;
}
export function cacheRecentProjects(projects: RecentProject[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(projects)); } catch { /* Database remains authoritative. */ }
}
function saveRecentProjects(projects: RecentProject[]): void {
  cacheRecentProjects(projects);
  persistProjects?.(projects);
}

const COLORS = ["#6b6b6b", "#5d5d5d", "#4f4f4f", "#414141", "#383838", "#303030"];

function normalizedProjectPath(path: string): string {
  const normalized = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || "/";
}

export function projectColor(path: string): string {
  let h = 0;
  for (let i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

export function loadRecentProjects(): RecentProject[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentProject[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => p && typeof p.path === "string" && p.path.trim() && typeof p.name === "string")
      .map((p) => ({
        path: p.path, name: p.name,
        openedAt: Number.isFinite(p.openedAt) && p.openedAt >= 0 ? p.openedAt : 0,
        ...(typeof p.branch === "string" ? { branch: p.branch } : {}),
        ...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
        ...(typeof p.color === "string" ? { color: p.color } : {}),
      }))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.openedAt - a.openedAt);
  } catch {
    return [];
  }
}

export function rememberProject(input: {
  path: string;
  name: string;
  branch?: string | null;
}): RecentProject[] {
  const key = normalizedProjectPath(input.path);
  const projects = loadRecentProjects();
  const list = projects.filter((p) => normalizedProjectPath(p.path) !== key);
  const prev = projects.find((p) => normalizedProjectPath(p.path) === key);
  list.unshift({
    path: input.path,
    name: input.name,
    branch: input.branch || undefined,
    openedAt: Date.now(),
    pinned: prev?.pinned,
    color: prev?.color || projectColor(input.path),
  });
  const next = list.slice(0, MAX);
  saveRecentProjects(next);
  return next;
}

export function setProjectPinned(path: string, pinned: boolean): RecentProject[] {
  const key = normalizedProjectPath(path);
  const next = loadRecentProjects().map((p) => (normalizedProjectPath(p.path) === key ? { ...p, pinned } : p));
  next.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.openedAt - a.openedAt);
  saveRecentProjects(next);
  return next;
}

export function renameRecentProject(path: string, name: string): RecentProject[] {
  const key = normalizedProjectPath(path);
  const next = loadRecentProjects().map((project) => {
    const projectKey = normalizedProjectPath(project.path);
    return projectKey === key ? { ...project, name } : project;
  });
  saveRecentProjects(next);
  return next;
}

export function removeRecentProject(path: string): RecentProject[] {
  const key = normalizedProjectPath(path);
  const next = loadRecentProjects().filter(
    (project) => normalizedProjectPath(project.path) !== key,
  );
  saveRecentProjects(next);
  return next;
}
