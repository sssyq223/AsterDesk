import type { SideAskParent } from "./types/sessions.js";

export type SidebarSort = "recent" | "created" | "oldest" | "name" | "manual";
export type SidebarSessionMeta = {
  pinned?: boolean;
  archived?: boolean;
  autoArchived?: true;
  autoArchiveExemptThrough?: number;
  order?: number;
  manualTitle?: boolean;
  sideAskParent?: SideAskParent;
};
export type SidebarProjectMeta = {
  name?: string;
  pinned?: boolean;
  archived?: boolean;
  collapsed?: boolean;
  order?: number;
};
export type SidebarPreferences = {
  sessionMeta: Record<string, SidebarSessionMeta>;
  projectMeta: Record<string, SidebarProjectMeta>;
  projectSort: SidebarSort;
  sessionView: { sort: SidebarSort; archived: boolean };
  openProjectPaths: string[];
};

export type RecentProject = {
  path: string;
  name: string;
  branch?: string;
  openedAt: number;
  pinned?: boolean;
  color?: string;
};
export type SidebarPersistenceState = SidebarPreferences & { recentProjects: RecentProject[] };

/** Record entries are replaced individually; null removes an entry. */
export type SidebarPreferencesPatch = Partial<Omit<SidebarPersistenceState, "sessionMeta" | "projectMeta">> & {
  sessionMeta?: Record<string, SidebarSessionMeta | null>;
  projectMeta?: Record<string, SidebarProjectMeta | null>;
};

export type SidebarPreferencesLoad = {
  dataDirectory: string;
  preferences: SidebarPersistenceState;
};
