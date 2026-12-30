import type { ProjectMemory } from "./filesystem.js";

/** Shared public types grouped by the owning application domain. */
export type AppNotificationKind = "task.completed" | "task.failed" | "memory.pending";

export type AppNotification = {
  id: string;
  kind: AppNotificationKind;
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode?: string;
  memoryCandidateId?: string;
  memoryTitle?: string;
  /** Host-correlated assistant work report; no worker content is exposed. */
  assistantReport?: { taskMessageId: string; callbackMessageId: string };
  /** Ordinary assistant reply: durable sidebar attention, no native banner. */
  assistantReply?: boolean;
  createdAt: string;
  readAt?: string | null;
};

export type NotificationListResult = {
  notifications: AppNotification[];
  unreadCount: number;
};

export type RemoteWorkspace = { hostKey: string; path: string };

export type ProjectWorkspace = {
  path: string;
  name: string;
  /** Best-effort git branch from .git/HEAD when available. */
  branch?: string;
};

export type ProjectRecord = {
  id: number;
  path: string;
  name: string;
  pinned: boolean;
  createdAt: number;
  lastOpenedAt: number;
};

export type ProjectGroupRoot = {
  path: string;
  name: string;
  position: number;
};

export type ProjectGroupRecord = {
  id: string;
  name: string;
  primaryPath: string;
  remote?: RemoteWorkspace;
  roots: ProjectGroupRoot[];
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  lastOpenedAt: number;
  /** True for a compatibility projection of an old single-folder project. */
  legacy?: boolean;
  /** Previously removed roots remain suppressed from legacy projections. */
  detachedPaths?: string[];
};

export type ProjectGroupContext = {
  groupId: string;
  roots: ProjectGroupRoot[];
  instructions: string;
  memory: ProjectMemory;
};

export type PullRequestSummary = {
  number: number;
  title: string;
  url: string;
  author?: string;
  headRefName?: string;
  baseRefName?: string;
  updatedAt?: string;
  isDraft?: boolean;
};

export type GitProjectCommit = {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  authoredAt: string;
  /** Parent commit SHAs in Git's first-parent order; omitted by older hosts. */
  parents?: string[];
};

export type GitProjectWorktree = {
  path: string;
  head: string;
  branch?: string;
  /** Commits on this branch that its upstream lacks, when an upstream exists. */
  ahead?: number;
  /** Commits on the upstream that this branch lacks. */
  behind?: number;
  /** Upstream ref name (`origin/main`), present only on a tracking branch. */
  upstream?: string;
  detached?: boolean;
  bare?: boolean;
  locked?: boolean;
  prunable?: boolean;
};

export type GitProjectWorkspaceFile = {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  additions: number;
  deletions: number;
};

export type GitProjectWorkspace = {
  clean: boolean;
  files: GitProjectWorkspaceFile[];
  additions: number;
  deletions: number;
  truncated?: boolean;
};

export type GitProjectDetails = {
  root: string;
  /** Worktree that resolved the requested project path, when it is linked. */
  currentWorktree?: GitProjectWorktree;
  repository: {
    name: string;
    remote?: string;
    branch?: string;
    head?: string;
  } | null;
  worktrees: GitProjectWorktree[];
  commits: GitProjectCommit[];
  workspace: GitProjectWorkspace;
};

/** A path that this session wrote to, as reported by loaded history. */
export type SessionTouchedPath = {
  /** Absolute path of the changed file. */
  path: string;
  additions: number;
  deletions: number;
};
/**
 * A worktree this conversation actually wrote into.
 *
 * Ordered by recency, so index 0 is what the composer chip shows collapsed.
 * The repository's other worktrees are absent on purpose: the chip answers
 * "what is this session working on", not "what exists in this repository".
 */
export type SessionWorktreeEvidence = {
  path: string;
  /** Main checkout, used to group worktrees that belong to one repository. */
  repoRoot: string;
  branch?: string;
  head?: string;
  detached?: boolean;
  /** Tracking ref (`origin/feat/x`); absent when the branch has no upstream. */
  upstream?: string;
  /** Commits this branch has that its upstream lacks. */
  ahead?: number;
  /** Commits the upstream has that this branch lacks. */
  behind?: number;
  /** False once the directory is gone; the chip then shows a stale state. */
  present: boolean;
  files: number;
  additions: number;
  deletions: number;
};

export type SessionWorkspaceEvidence = {
  startupPath?: string;
  /** How the launch directory relates to Git. `unknown` means it was not sent. */
  /** Root of the worktree the session was launched from, when it is in a repo. */
  startupWorktreePath?: string;
  startupBranch?: string;
  startupHead?: string;
  startupKind: "project" | "worktree" | "non-project" | "missing" | "unknown";
  worktrees: SessionWorktreeEvidence[];
};

/**
 * `authKind` for a provider row whose credential is a vendor-account OAuth
 * login rather than a pasted API key. Shared so main, the sidecar runtime and
 * the renderer all branch on the same spelling.
 */
