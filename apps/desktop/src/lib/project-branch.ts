import { normalizeProjectPath } from "./sidebar-preferences.ts";

/** A project path paired with the branch last observed for it. */
export type BranchSource = {
  path?: string | null;
  branch?: string | null;
};

/**
 * Resolve the composer branch chip without waiting on the host.
 *
 * `workspace.branch` is only written after `api.setProject()` finishes reading
 * git in the main process. A session switch commits the transcript immediately
 * and aligns the workspace in the background (see `alignWorkspace` in
 * session-slice), so the toolbar painted with every other control ready and the
 * chip arrived a beat later, shoving the permission and model controls aside.
 *
 * The active workspace stays authoritative the moment it points at the
 * session's project — including when it reports no branch at all, because a
 * plain folder must not inherit a stale branch from when it was a repository.
 * Before that moment, the branch recorded for that path by an earlier
 * activation is the same value the host is about to answer with.
 */
export function resolveProjectBranch(input: {
  projectPath?: string | null;
  workspace?: BranchSource | null;
  /** Projects opened this session, freshest first. */
  openProjects?: readonly BranchSource[];
  /** Persisted recent projects; survives a renderer restart. */
  recentProjects?: readonly BranchSource[];
}): string | undefined {
  const key = normalizeProjectPath(input.projectPath);
  if (!key) return undefined;
  const matches = (candidate?: BranchSource | null) =>
    normalizeProjectPath(candidate?.path) === key;

  if (matches(input.workspace)) {
    return input.workspace?.branch?.trim() || undefined;
  }
  for (const source of [input.openProjects, input.recentProjects]) {
    const branch = source?.find(matches)?.branch?.trim();
    if (branch) return branch;
  }
  return undefined;
}
