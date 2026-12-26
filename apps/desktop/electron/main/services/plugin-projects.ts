import type { PluginProjectInfo } from "@asterdesk/plugin-sdk";
import { isActiveInProject, type ActivationScope, type ProjectGroupRecord, type ProjectRecord } from "@asterdesk/shared";
import type { GroupHost } from "../workspace-roots";

const catalog = "projects.list";
const groups = "project.groups.list";
const timeout = 5_000;

function validName(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function validGroup(group: ProjectGroupRecord): boolean {
  return validName(group?.primaryPath) && validName(group.name) && Array.isArray(group.roots) &&
    group.roots.every(root => validName(root?.path) && validName(root.name) && Number.isFinite(root.position));
}

/** Only return display metadata. In particular, group membership is not a grant to sibling roots. */
export function createPluginProjectLister(
  getHost: () => GroupHost | null,
  scopes: ReadonlyMap<string, ActivationScope>,
  report: (method: string) => void,
): (pluginId: string) => Promise<PluginProjectInfo[]> {
  return async pluginId => {
    const host = getHost();
    const initial = scopes.get(pluginId);
    if (!initial) return [];
    if (!host?.isAvailable()) {
      report(catalog);
      return [];
    }
    const current = () => getHost() === host && host.isAvailable() && scopes.has(pluginId);
    let projects: ProjectRecord[];
    try {
      const result = await host.call(catalog, undefined, timeout) as { projects?: ProjectRecord[] } | null;
      if (!Array.isArray(result?.projects) || !result.projects.every(row =>
        Number.isSafeInteger(row?.id) && row.id > 0 && validName(row.path) && validName(row.name) &&
        Number.isFinite(row.lastOpenedAt))) {
        report(catalog);
        return [];
      }
      projects = result.projects;
    } catch {
      report(catalog);
      return [];
    }
    if (!projects.length || !current()) return [];
    const byPrimary = new Map<string, ProjectGroupRecord>();
    try {
      const result = await host.call(groups, undefined, timeout) as { groups?: ProjectGroupRecord[] } | null;
      if (Array.isArray(result?.groups) && result.groups.every(validGroup)) {
        for (const group of result.groups) byPrimary.set(group.primaryPath, group);
      } else report(groups);
    } catch {
      report(groups);
    }
    const latest = scopes.get(pluginId);
    if (!latest || !current()) return [];
    const allowed = (path: string) => [initial, latest].every(scope =>
      (scope.mode === "global" || scope.mode === "projects") && isActiveInProject({ enabled: true, scope }, path));
    return projects.filter(row => allowed(row.path))
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || a.id - b.id)
      .map(row => {
        const group = byPrimary.get(row.path);
        const primary = group?.roots.find(root => root.path === row.path);
        const extra = (group?.roots ?? []).filter(root => root.path !== row.path && allowed(root.path))
          .sort((a, b) => a.position - b.position)
          .map(({ path, name }) => ({ path, name, primary: false }));
        return {
          projectId: String(row.id), name: group?.name ?? row.name, primaryPath: row.path,
          roots: [{ path: row.path, name: primary?.name ?? row.name, primary: true }, ...extra],
        };
      });
  };
}
