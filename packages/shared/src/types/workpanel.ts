/** Shared public types grouped by the owning application domain. */
// --- Work panel (review / browser / files / plugin views) ---

export type DiffLineType = "add" | "del" | "context";

export type DiffLine = {
  type: DiffLineType;
  text: string;
};

export type DiffHunk = {
  /** Raw `@@ -a,b +c,d @@ …` header line. */
  header: string;
  lines: DiffLine[];
};

export type ReviewChangeOperation = "write" | "edit" | "delete";
export type ReviewChangeStatus = "added" | "modified" | "deleted";
export type ReviewChangeState = "active" | "rolledBack";

/**
 * Durable, message-owned change evidence returned by a workspace mutation.
 * Unlike WorkspaceDiff, this record remains valid after a git commit.
 */
export type ReviewChange = {
  version: 1;
  snapshotId: string;
  messageId: string;
  path: string;
  operation: ReviewChangeOperation;
  status: ReviewChangeStatus;
  state: ReviewChangeState;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary?: boolean;
  truncated?: boolean;
  reversible: boolean;
};

export type ReviewRollbackStatus =
  | "rolledBack"
  | "alreadyRolledBack"
  | "conflict"
  | "unavailable";

export type ReviewRollbackResult = {
  status: ReviewRollbackStatus;
  snapshotId: string;
  messageId?: string;
  path?: string;
};

export type DiffFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked";

export type DiffFile = {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary?: boolean;
  /** Patch exceeded the per-file cap; hunks are omitted. */
  tooLarge?: boolean;
  hunks: DiffHunk[];
};

export type WorkspaceDiff = {
  /** Workspace root is a git work tree. */
  repo: boolean;
  /** No pending changes (only meaningful when repo). */
  clean: boolean;
  files: DiffFile[];
  /** File list hit the cap; more changes exist than listed. */
  truncated?: boolean;
};

/** Renderer-owned directory metadata; Main overlays any live guest state. */
export type BrowserTabDirectoryEntry = {
  tabId: string;
  title: string;
  url: string;
};

/** Optional context carried by the renderer's plugin-view open IPC. */
export type PluginViewOpenContext = {
  /** Transient identity of an explicit reveal, not part of the page key. */
  openRequestId?: string;
  sessionId?: string;
  /** Selected tab; browserTabs does not change the active guest. */
  tabId?: string;
  location?: string;
  selection?: string;
  /** Complete browser directory for sessionId, including unloaded tabs. */
  browserTabs?: BrowserTabDirectoryEntry[];
};

export type BrowserAction = "back" | "forward" | "reload" | "stop";

export type BrowserState = {
  /** User-owned mute for this tab; optional for older hosts. */
  audioMuted?: boolean;
  audible?: boolean;
  sessionId?: string;
  /** Active browser automation; legacy field name, not debugger connectivity or a control lock. */
  agentConnected?: boolean;
  url: string;
  title: string;
  /** URL of the page's own favicon, when Chromium reported one. */
  favicon?: string;
  /** Renderer work-panel tab currently owning the native browser surface. */
  tabId?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
};
