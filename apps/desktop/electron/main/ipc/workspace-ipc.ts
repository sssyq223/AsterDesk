import { clipboard, dialog, nativeImage, shell } from "electron";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  ErrorCodes,
  IPC,
  type ComposerCommand,
  type ComposerPasteFile,
  type FsChatRefProjectRoot,
  type FsChatRefResolveResult,
  type ProjectGroupRecord,
  type SessionTouchedPath,
} from "@asterdesk/shared";
import {
  loadComposerTemplates,
  type ComposerTemplate,
} from "@asterdesk/agent-runtime";
import { cloneGitRepository } from "../git-clone";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { readGitProjectDetails } from "../git-project";
import { collectSessionWorkspaceEvidence } from "../session-workspace-evidence";
import {
  importComposerFiles,
  saveComposerPasteFiles,
} from "../composer-paste";
import {
  consumeComposerPickerSelection,
  rememberComposerPickerSelection,
} from "../composer-picker";
import { collectWorkspaceDiff } from "@asterdesk/host-runtime";
import { parseAllowedExternalUrl } from "../safe-open-external";
import {
  isAttachmentBlobRef,
  listDir,
  readOpenableFile,
  readOpenableImage,
  resolveOpenablePath,
  resolveRealOpenablePath,
} from "@asterdesk/host-runtime";
import { resolveChatFileRef, type ChatRefTargetKind } from "../chat-ref-resolve";
import { canPreviewExternalFile, externalPreviewTarget, planPreviewRoot } from "../session-file-preview";
import { createSessionLinkRecovery } from "../session-link-recovery";
import { getWorkspaceFileIndex } from "../fs-index";
import {
  projectFolderPaths,
  refreshProjectGroups,
  rememberProjectGroups,
  workspaceRootsFor,
} from "../workspace-roots";
import { BROWSER_PLUGIN_ID, type BrowserHost } from "../browser-host";
import type { AgentSidecar } from "../agent-sidecar";
import { GitProjectWatcher } from "../git-watch";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { ClipboardHistory } from "../clipboard-history";
import type { PluginRuntime } from "../plugin-runtime";
import type { IpcRegistrar } from "./types";

type WorkspaceRecord = { path: string; name: string };

function isRemote(path: string): boolean {
  return /^remote-project:/i.test(path);
}

function localFolder(path: string): string {
  if (isRemote(path)) {
    throw Object.assign(new Error("Remote projects do not have a local directory"), { code: "UNSUPPORTED" });
  }
  return resolve(path);
}

function projectIdentity(path: string): string {
  return isRemote(path) ? path : resolve(path);
}

export function createComposerTemplateLoader(
  logger: Pick<Logger, "app">,
): (root: string | null) => Promise<ComposerTemplate[]> {
  let cache: { key: string; at: number; templates: ComposerTemplate[] } | null = null;
  return async (root) => {
    if (root && isRemote(root)) root = null;
    const key = root ?? "";
    const now = Date.now();
    if (cache && cache.key === key && now - cache.at < 5000) {
      return cache.templates;
    }
    const { templates, diagnostics } = await loadComposerTemplates(root);
    for (const diagnostic of diagnostics) {
      logger.app("diagnostics", "warn", "composer template diagnostic", { data: diagnostic });
    }
    cache = { key, at: now, templates };
    return templates;
  };
}

export type WorkspaceIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  isDevelopmentBuild: boolean;
  plugins: PluginRuntime;
  browserHost: BrowserHost;
  clipboardHistory: ClipboardHistory;
  persistenceOutbox: Pick<PersistenceOutbox, "assertRecoveryReady">;
  logger: Pick<Logger, "app">;
  recordPastedClipboardFiles: (files: ComposerPasteFile[]) => void;
  currentWorkspacePath: () => string | null;
  setCurrentWorkspacePath: (path: string | null) => void;
  releasePluginProject?: (path: string) => void;
  withGitBranch: (workspace: WorkspaceRecord | null) => Promise<unknown>;
  sendToRenderer: (channel: string, payload?: unknown) => void;
  stripWinLongPrefix: (path: string) => string;
};

export function registerWorkspaceIpc({
  registrar,
  getHost,
  getSidecar,
  dataDir,
  isDevelopmentBuild,
  plugins,
  browserHost,
  clipboardHistory,
  persistenceOutbox,
  logger,
  recordPastedClipboardFiles,
  currentWorkspacePath,
  setCurrentWorkspacePath,
  releasePluginProject,
  withGitBranch,
  stripWinLongPrefix,
  sendToRenderer,
}: WorkspaceIpcDependencies): void {
  let host: HostProcess | null = null;
  // One watcher for the process: repositories are keyed by root, so switching
  // projects keeps the previous watch alive until it is explicitly dropped.
  const gitWatcher = new GitProjectWatcher((root) =>
    sendToRenderer(IPC.event.projectGitChanged, { path: root }),
  );
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      getSidecar();
      return fn(...args);
    });
  };
  const handleWithEvent = (
    channel: string,
    fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => Promise<any>,
  ) => {
    registrar.handleWithEvent(channel, async (event, ...args) => {
      host = getHost();
      getSidecar();
      return fn(event, ...args);
    });
  };
  const assertMainWindowSender = registrar.assertMainWindowSender;

  const managedProjectPath = async (input: unknown): Promise<string> => {
    if (!host) throw new Error("host unavailable");
    const requestedPath = typeof input === "string" ? input.trim() : "";
    if (!requestedPath) {
      throw Object.assign(new Error("project path required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const projectPath = localFolder(requestedPath);
    const listed = (await host.call("projects.list")) as {
      projects?: Array<{ path?: string }>;
    };
    const known = (listed.projects ?? []).some((project) => {
      const candidate = String(project?.path ?? "").trim();
      return candidate && projectIdentity(candidate) === projectPath;
    });
    if (!known) {
      throw Object.assign(new Error("project not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw Object.assign(new Error("project folder not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return projectPath;
  };

  handle(IPC.invoke.projectGet, async () => {
    if (!host) throw new Error("host unavailable");
    let res = (await host.call("workspace.get")) as {
      workspace: { path: string; name: string } | null;
    };
    // Dev convenience only: never auto-open the app bundle directory as the
    // workspace in a packaged build.
    const seed =
      process.env.ASTERDESK_SEED_WORKSPACE ||
      process.env.ASTERDESK_WORKSPACE ||
      (isDevelopmentBuild ? join(__dirname, "../../..") : "");
    if (!res.workspace && seed) {
      try {
        res = (await host.call("workspace.set", { path: seed })) as {
          workspace: { path: string; name: string } | null;
        };
      } catch {
        // ignore seed failures
      }
    }
    return { workspace: await withGitBranch(res.workspace) };
  });
  handle(IPC.invoke.projectList, async () => {
    if (!host) throw new Error("host unavailable");
    return host.call("projects.list");
  });
  handle(IPC.invoke.projectGroupList, async () => {
    if (!host) throw new Error("host unavailable");
    const result = (await host.call("project.groups.list")) as {
      groups?: ProjectGroupRecord[];
    };
    // Main answers the plugin-facing workspace payload from this snapshot, so
    // the one authoritative list call is what keeps it warm.
    rememberProjectGroups(result?.groups ?? null);
    return result;
  });
  handleWithEvent(IPC.invoke.projectGroupCreateRemote, async (event, input: unknown) => {
    assertMainWindowSender(event);
    const owner = getHost();
    const paired = getActiveRemoteHostsBoot();
    if (!owner || !paired) throw new Error("Remote project service unavailable");
    const field = (key: string) => {
      const value: unknown = input && typeof input === "object" ? Reflect.get(input, key) : undefined;
      if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f]/.test(value)) {
        throw Object.assign(new Error(`Invalid remote project ${key}`), { errorCode: ErrorCodes.INVALID_ARGUMENT });
      }
      return value.trim();
    };
    const name = field("name"), hostKey = field("hostKey"), path = field("path");
    if (path.length > 4096 || !/^(?:\/|[a-zA-Z]:[\\/])/.test(path)) {
      throw Object.assign(new Error("Absolute remote path required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const hosts = await paired.list();
    if (getHost() !== owner || paired !== getActiveRemoteHostsBoot() || !hosts.some(h => h.hostKey === hostKey)) {
      throw Object.assign(new Error("Remote host is not paired"), { errorCode: ErrorCodes.NOT_FOUND });
    }
    const created = await owner.call("project.group.createRemote", { name, hostKey, path });
    if (getHost() !== owner) throw new Error("Project host changed during creation");
    await refreshProjectGroups(owner);
    return created;
  });
  handle(
    IPC.invoke.projectGroupCreate,
    async (input: { name?: unknown; folders?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const folders = Array.isArray(input.folders)
        ? input.folders.filter((path): path is string => typeof path === "string")
        : [];
      if (!name || folders.length === 0) {
        throw Object.assign(new Error("project group name and folders required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const safeFolders = [
        ...new Set(
          folders
            .map((path) => path.trim())
            .filter((path) => path.length > 0)
            .map(localFolder),
        ),
      ];
      if (safeFolders.some((path) => !existsSync(path) || !statSync(path).isDirectory())) {
        throw Object.assign(new Error("project group folders must be directories"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const created = await host.call("project.group.create", {
        name,
        folders: safeFolders,
      });
      void refreshProjectGroups(host);
      return created;
    },
  );
  handle(
    IPC.invoke.projectGroupUpdate,
    async (input: { groupId?: unknown; name?: unknown; folders?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const folders = Array.isArray(input.folders)
        ? input.folders.filter((path): path is string => typeof path === "string")
        : [];
      if (!groupId || !name || folders.length === 0) {
        throw Object.assign(new Error("project group id, name and folders required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const safeFolders = [
        ...new Set(
          folders
            .map((path) => path.trim())
            .filter((path) => path.length > 0)
            .map(localFolder),
        ),
      ];
      if (safeFolders.some((path) => !existsSync(path) || !statSync(path).isDirectory())) {
        throw Object.assign(new Error("project group folders must be directories"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const updated = await host.call("project.group.update", {
        groupId,
        name,
        folders: safeFolders,
      });
      void refreshProjectGroups(host);
      return updated;
    },
  );
  handle(
    IPC.invoke.projectGroupRename,
    async (input: { groupId?: unknown; name?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!groupId || !name) {
        throw Object.assign(new Error("project group id and name required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const renamed = await host.call("project.group.rename", { groupId, name });
      void refreshProjectGroups(host);
      return renamed;
    },
  );
  handle(IPC.invoke.projectGroupMemoryGet, async (input: { groupId?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
    if (!groupId) throw new Error("project group id required");
    return host.call("project.group.memory.get", { groupId });
  });
  handle(
    IPC.invoke.projectGroupMemorySave,
    async (input: { groupId?: unknown; entries?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      if (!groupId || !Array.isArray(input.entries)) {
        throw new Error("project group id and entries required");
      }
      return host.call("project.group.memory.set", {
        groupId,
        entries: input.entries,
      });
    },
  );
  handle(
    IPC.invoke.projectGroupInstructionsGet,
    async (input: { groupId?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      if (!groupId) throw new Error("project group id required");
      return host.call("project.group.instructions.get", { groupId });
    },
  );
  handle(
    IPC.invoke.projectGroupInstructionsSave,
    async (input: { groupId?: unknown; content?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const content = typeof input.content === "string" ? input.content : "";
      if (!groupId) throw new Error("project group id required");
      return host.call("project.group.instructions.set", { groupId, content });
    },
  );
  handle(IPC.invoke.projectOpenFolder, async (path: string) => {
    if (!host) throw new Error("host unavailable");
    const requestedPath = String(path ?? "").trim();
    if (!requestedPath) {
      throw Object.assign(new Error("project path required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    // Open only known project records so the renderer cannot probe arbitrary
    // filesystem paths through this channel.
    const listed = (await host.call("projects.list")) as {
      projects?: Array<{ path?: string }>;
    };
    const projectPath = localFolder(requestedPath);
    const known = (listed.projects ?? []).some((project) => {
      const candidate = String(project?.path ?? "").trim();
      return candidate && projectIdentity(candidate) === projectPath;
    });
    if (!known) {
      throw Object.assign(new Error("project not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw Object.assign(new Error("folder not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const openError = await shell.openPath(stripWinLongPrefix(projectPath));
    if (openError) throw new Error(openError);
    return { ok: true, path: projectPath };
  });
  handle(IPC.invoke.projectGitDetails, async (input: { path?: unknown } = {}) => {
    const projectPath = await managedProjectPath(input.path);
    // The panel asks for details whenever it mounts or the project changes, so
    // this is also the moment to start watching that repository. From then on
    // commits, fetches and edits arrive as events instead of waiting for the
    // slow poll to notice them.
    gitWatcher.watch(projectPath);
    return readGitProjectDetails(projectPath);
  });
  // The composer chip asks where this conversation is working. Deliberately not
  // routed through managedProjectPath: a session launched from C:\ routinely
  // writes into repositories elsewhere, and those paths are not registered
  // projects. The renderer only sends paths that loaded history already proved
  // were written, so the set stays small and bounded.
  //
  // The field is `touched`, not a list of paths to act on: these are evidence
  // of what history already did, never instructions for a filesystem write.
  // Attachment import must keep going through a picker token, and main's own
  // path input stays reserved for that forbidden shape.
  handle(IPC.invoke.sessionWorkspaceEvidence, async (input: {
    touched?: unknown;
    startupPath?: unknown;
  } = {}) => {
    const touched = Array.isArray(input.touched) ? input.touched : [];
    const entries: SessionTouchedPath[] = [];
    for (const value of touched) {
      if (typeof value !== "object" || value === null) continue;
      const record = value as { path?: unknown; additions?: unknown; deletions?: unknown };
      if (typeof record.path !== "string" || !record.path) continue;
      entries.push({
        path: record.path,
        additions: typeof record.additions === "number" && record.additions >= 0 ? record.additions : 0,
        deletions: typeof record.deletions === "number" && record.deletions >= 0 ? record.deletions : 0,
      });
      // A defensive cap: a pathological session must not turn one chip render
      // into thousands of filesystem probes.
      if (entries.length >= 500) break;
    }
    return collectSessionWorkspaceEvidence(entries, {
      startupPath: typeof input.startupPath === "string" && input.startupPath ? input.startupPath : undefined,
    });
  });
  handle(IPC.invoke.projectOpen, async () => {
    if (!host) throw new Error("host unavailable");
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) {
      return { workspace: null, canceled: true };
    }
    const res = (await host.call("workspace.set", {
      path: result.filePaths[0],
    })) as { workspace: { path: string; name: string } | null };
    setCurrentWorkspacePath(res.workspace?.path ?? result.filePaths[0]);
    return { workspace: await withGitBranch(res.workspace), canceled: false };
  });
  handle(IPC.invoke.projectPickFolders, async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "multiSelections", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { folders: [], canceled: true };
    }
    return { folders: result.filePaths, canceled: false };
  });
  handle(IPC.invoke.projectClone, async (input: { url?: string } = {}) => {
    const current = currentWorkspacePath();
    const parentDefault = current && !isRemote(current)
      ? dirname(current)
      : homedir();
    const picked = await dialog.showOpenDialog({
      defaultPath: parentDefault,
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || !picked.filePaths[0]) {
      return { workspace: null, canceled: true };
    }
    const dest = await cloneGitRepository({
      url: input.url ?? "",
      parentPath: picked.filePaths[0],
    });
    const workspace = await withGitBranch({
      path: dest,
      name: dest.split(/[\\/]/).filter(Boolean).at(-1) || dest,
    });
    return { workspace, canceled: false };
  });

  handle(
    IPC.invoke.projectCloneCheckout,
    async (input: { url?: unknown; parentPath?: unknown } = {}) => {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      const parentPath =
        typeof input.parentPath === "string" ? input.parentPath.trim() : "";
      if (!url || !parentPath) {
        throw Object.assign(
          new Error("repository URL and parent folder required"),
          { errorCode: ErrorCodes.INVALID_ARGUMENT },
        );
      }
      localFolder(parentPath);
      // Clone only. The renderer still creates the logical project group, so
      // the active host workspace stays untouched until activation.
      const dest = await cloneGitRepository({ url, parentPath });
      return {
        path: dest,
        name: dest.split(/[\\/]/).filter(Boolean).at(-1) || dest,
      };
    },
  );
  handle(IPC.invoke.projectSet, async (path: string) => {
    if (!host) throw new Error("host unavailable");
    const owner = host;
    const res = (await owner.call("workspace.set", { path })) as {
      workspace: { path: string; name: string } | null;
    };
    if (owner !== getHost()) throw new Error("Project host changed during selection");
    setCurrentWorkspacePath(res.workspace?.path ?? null);
    return { workspace: await withGitBranch(res.workspace) };
  });
  handle(IPC.invoke.projectClear, async () => {
    setCurrentWorkspacePath(null);
    if (!host) throw new Error("host unavailable");
    return host.call("workspace.clear");
  });
  handle(IPC.invoke.projectRemove, async (input: { path?: unknown } = {}) => {
    const requestedPath =
      typeof input.path === "string" ? input.path.trim() : "";
    if (!requestedPath) {
      throw Object.assign(new Error("project path required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    // Deletion only touches host records, so a project whose folder was moved
    // or deleted on disk stays deletable: deliberately no existence check.
    const projectPath = projectIdentity(requestedPath);
    // Project removal deletes its sessions too. Unknown recovery rows must not
    // resurrect them after this destructive operation.
    await persistenceOutbox.assertRecoveryReady();
    const result = (await host.call("projects.remove", {
      path: projectPath,
    })) as { removed?: boolean; sessionsRemoved?: number };
    const removed = Boolean(result?.removed);
    if (removed) releasePluginProject?.(projectPath);
    if (removed && isRemote(projectPath)) await refreshProjectGroups(host);
    const workspacePath = currentWorkspacePath();
    if (removed && workspacePath && projectIdentity(workspacePath) === projectPath) {
      // Leaving the host bound to a deleted project would re-create it on boot.
      setCurrentWorkspacePath(null);
      await host.call("workspace.clear");
    }
    return {
      removed,
      sessionsRemoved: Number(result?.sessionsRemoved ?? 0),
    };
  });
  const memoryRpc = async (method: string, input: unknown) => {
    if (!host) throw new Error("host unavailable");
    return host.call(method, input);
  };
  handle(IPC.invoke.memorySettingsGet, (input: unknown = {}) => memoryRpc("memory.settings.get", input));
  handle(IPC.invoke.memorySettingsSet, (input: unknown = {}) => memoryRpc("memory.settings.set", input));
  handle(IPC.invoke.memoryManage, (input: unknown = {}) => memoryRpc("memory.manage", input));
  handle(IPC.invoke.memoryList, (input: unknown = {}) => memoryRpc("memory.list", input));
  handle(IPC.invoke.memorySearch, (input: unknown = {}) => memoryRpc("memory.search", input));
  handle(IPC.invoke.memoryGet, (input: unknown = {}) => memoryRpc("memory.get", input));
  handle(IPC.invoke.memorySave, (input: unknown = {}) => memoryRpc("memory.save", input));
  handle(IPC.invoke.memoryUpdate, (input: unknown = {}) => memoryRpc("memory.update", input));
  handle(IPC.invoke.memoryForget, (input: unknown = {}) => memoryRpc("memory.forget", input));
  handle(IPC.invoke.memoryRestore, (input: unknown = {}) => memoryRpc("memory.restore", input));
  handle(IPC.invoke.memoryAudit, (input: unknown = {}) => memoryRpc("memory.audit", input));
  handle(IPC.invoke.memoryCandidateList, (input: unknown = {}) => memoryRpc("memory.candidate.list", input));
  handle(IPC.invoke.memoryCandidateAccept, (input: unknown = {}) => memoryRpc("memory.candidate.accept", input));
  handle(IPC.invoke.memoryCandidateReject, (input: unknown = {}) => memoryRpc("memory.candidate.reject", input));

  handle(
    IPC.invoke.projectMemoryGet,
    async (input: { projectPath?: unknown } = {}) => {
      const projectPath = await managedProjectPath(input.projectPath);
      if (!host) throw new Error("host unavailable");
      return host.call("project.memory.get", { path: projectPath });
    },
  );

  handle(
    IPC.invoke.projectMemorySave,
    async (input: {
      projectPath?: unknown;
      content?: unknown;
      entries?: unknown;
    } = {}) => {
      const projectPath = await managedProjectPath(input.projectPath);
      if (!host) throw new Error("host unavailable");
      if (Array.isArray(input.entries)) {
        return host.call("project.memory.set", {
          path: projectPath,
          entries: input.entries,
        });
      }
      const content = typeof input.content === "string" ? input.content : "";
      return host.call("project.memory.set", { path: projectPath, content });
    },
  );

  handleWithEvent(IPC.invoke.composerPickFiles, async (event) => {
    const result = await dialog.showOpenDialog({
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { token: null, canceled: true };
    }
    return {
      token: rememberComposerPickerSelection(result.filePaths, event.sender.id),
      canceled: false,
    };
  });

  handleWithEvent(IPC.invoke.composerPickPhotos, async (event) => {
    const result = await dialog.showOpenDialog({
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { token: null, canceled: true };
    }
    return {
      token: rememberComposerPickerSelection(result.filePaths, event.sender.id),
      canceled: false,
    };
  });

  handleWithEvent(
    IPC.invoke.composerImportFiles,
    async (
      event,
      input: { sessionId?: unknown; token?: unknown } = {},
    ) => {
      if (!host) throw new Error("host unavailable");
      const sessionId =
        typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId) {
        throw Object.assign(new Error("session required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      // Do not load an old conversation's transcript just to authorize an import.
      const session = (await host.call("session.exists", { id: sessionId })) as {
        exists: boolean;
      };
      if (!session.exists) {
        throw Object.assign(new Error("session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      const paths = consumeComposerPickerSelection(input.token, event.sender.id);
      return {
        files: await importComposerFiles(
          dataDir,
          sessionId,
          paths,
        ),
      };
    },
  );

  handleWithEvent(
    IPC.invoke.clipboardRecordPaste,
    async (event, input: { text?: unknown } = {}) => {
      assertMainWindowSender(event);
      if (typeof input.text !== "string") {
        throw Object.assign(new Error("text must be a string"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      clipboardHistory.recordText(input.text);
      return { ok: true };
    },
  );

  handleWithEvent(
    IPC.invoke.clipboardWriteImage,
    async (event, input: { data?: unknown; text?: unknown; html?: unknown } = {}) => {
      assertMainWindowSender(event);
      if (typeof input.data !== "string" || !input.data.trim()) {
        throw Object.assign(new Error("image data must be a nonempty image string"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (input.text !== undefined && typeof input.text !== "string") {
        throw Object.assign(new Error("clipboard text must be a string"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (input.html !== undefined && typeof input.html !== "string") {
        throw Object.assign(new Error("clipboard HTML must be a string"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const source = input.data.trim();
      const image = source.startsWith("data:image/")
        ? nativeImage.createFromDataURL(source)
        : nativeImage.createFromBuffer(Buffer.from(source, "base64"));
      if (image.isEmpty()) {
        throw Object.assign(new Error("image data is invalid"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      clipboard.write({ image, text: input.text ?? "", html: input.html ?? "" });
      return { ok: true };
    },
  );

  handleWithEvent(
    IPC.invoke.composerPasteFiles,
    async (event, input: { sessionId?: unknown; files?: unknown } = {}) => {
      assertMainWindowSender(event);
      if (!host) throw new Error("host unavailable");
      const sessionId =
        typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId) {
        throw Object.assign(new Error("session required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      // The optimistic preview is already visible and the user may be typing.
      // Keep validation independent of the conversation's history size.
      const session = (await host.call("session.exists", { id: sessionId })) as {
        exists: boolean;
      };
      if (!session.exists) {
        throw Object.assign(new Error("session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      if (!Array.isArray(input.files)) {
        throw Object.assign(new Error("files must be an array"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const files = input.files as ComposerPasteFile[];
      const saved = await saveComposerPasteFiles(dataDir, sessionId, files);
      recordPastedClipboardFiles(files);
      return { files: saved };
    },
  );

  handle(IPC.invoke.workspaceDiff, async () => {
    if (!host) throw new Error("host unavailable");
    const res = (await host.call("workspace.get")) as {
      workspace: { path: string } | null;
    };
    const cwd = res.workspace?.path;
    if (!cwd || isRemote(cwd)) {
      return { repo: false, clean: true, files: [] };
    }
    return collectWorkspaceDiff(cwd);
  });
  handle(
    IPC.invoke.workspaceReviewRollback,
    async (input: { sessionId: string; snapshotId: string }) => {
      if (!host) throw new Error("host unavailable");
      return host.call("review.rollback", input);
    },
  );

  handle(
    IPC.invoke.statsGetTokenUsageHistory,
    async (input?: { startDate?: number; endDate?: number; bucket?: string }) => {
      if (!host) throw new Error("host unavailable");
      return host.call("stats.getTokenUsageHistory", input ?? {});
    },
  );

  handle(
    IPC.invoke.browserNavigate,
    async (input: { url?: string; sessionId?: string } = {}) => {
      if (!plugins.getLoaded(BROWSER_PLUGIN_ID)) {
        throw Object.assign(new Error("Browser plugin is disabled"), {
          errorCode: "UNAVAILABLE",
        });
      }
      return browserHost.navigate(
        { url: String(input.url ?? "") },
        input.sessionId,
        false,
      );
    },
  );

  handle(IPC.invoke.browserAction, async (input: { action?: string } = {}) => {
    if (!plugins.getLoaded(BROWSER_PLUGIN_ID)) {
      throw Object.assign(new Error("Browser plugin is disabled"), {
        errorCode: "UNAVAILABLE",
      });
    }
    const action = String(input.action ?? "");
    if (
      action === "back" ||
      action === "forward" ||
      action === "reload" ||
      action === "stop"
    ) {
      browserHost.action(action);
    }
    return { ok: true };
  });

  handle(
    IPC.invoke.browserSetBounds,
    async () => {
      // Plugin chrome owns the clamped hole. Unclamped renderer bounds must
      // not place the guest over chat/composer.
      return { ok: true };
    },
  );

  handle(IPC.invoke.browserSetVisible, async (input: { visible?: boolean } = {}) => {
    if (!plugins.getLoaded(BROWSER_PLUGIN_ID) || input.visible !== true) {
      browserHost.setGuestVisible(BROWSER_PLUGIN_ID, false);
      return { ok: true };
    }
    browserHost.setGuestVisible(BROWSER_PLUGIN_ID, true);
    return { ok: true };
  });

  handle(IPC.invoke.browserOpenExternal, async (input: { url?: string } = {}) => {
    const raw = String(input.url ?? "").trim();
    if (raw) {
      const allowed = parseAllowedExternalUrl(raw);
      if (allowed) await shell.openExternal(allowed);
      return { ok: true };
    }
    browserHost.openExternal();
    return { ok: true };
  });

  handle(IPC.invoke.browserGetState, async () => {
    return browserHost.getState();
  });

  const requireWorkspaceRoot = async () => {
    if (!host) throw new Error("host unavailable");
    const res = (await host.call("workspace.get")) as {
      workspace: { path: string } | null;
    };
    const root = res.workspace?.path;
    if (!root) {
      throw Object.assign(new Error("workspace required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (isRemote(root)) throw Object.assign(new Error("Remote projects are plugin read-only"), { code: "UNSUPPORTED" });
    return root;
  };

  handle(IPC.invoke.fsList, async (input: { path?: string } = {}) => {
    const root = await requireWorkspaceRoot();
    return { entries: await listDir(root, String(input.path ?? "")) };
  });

  /**
   * Roots the host file tab may read besides the workspace: the session stores,
   * plus every *other* folder of the project group. ADR 0249 §5 makes a
   * registered group root a valid containment base, so a chat reference that
   * resolves in a sibling folder still opens instead of failing containment —
   * which is what a user without the file view would otherwise see.
   */
  const fsExtraRoots = async (workspaceRoot: string | null): Promise<string[]> => [
    join(dataDir, "scratch"),
    join(dataDir, "attachments"),
    ...projectFolderPaths(workspaceRoot).filter((path) => path !== workspaceRoot),
  ];

  /**
   * The session's own scratch directory (ADR 0124), or null when the session
   * is not known. host-core owns that layout, so it is asked rather than
   * re-derived here.
   */
  const sessionScratchRoot = async (
    sessionId: string | undefined,
  ): Promise<string | null> => {
    const id = String(sessionId ?? "").trim();
    if (!id || !host) return null;
    try {
      const result = await host.call<{ path: string }>("session.getScratchPath", {
        sessionId: id,
      });
      const path = String(result?.path ?? "").trim();
      return path || null;
    } catch {
      return null;
    }
  };

  /**
   * The open project as a whole, for completion and containment: its group's
   * folders primary-first, or just the workspace when no group resolves. A
   * single-folder project is a one-element list, so callers never special-case.
   */
  const projectRootsFor = (
    workspaceRoot: string | null,
  ): FsChatRefProjectRoot[] => {
    const { roots } = workspaceRootsFor(workspaceRoot);
    if (roots && roots.length > 0) return roots;
    if (!workspaceRoot) return [];
    const name =
      workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? workspaceRoot;
    return [{ path: workspaceRoot, name, primary: true }];
  };

  const allowExternalPreview = async (sessionId?: string): Promise<boolean> => {
    const currentHost = getHost();
    return currentHost ? canPreviewExternalFile(method => currentHost.call(method), sessionId) : false;
  };

  const optionalWorkspaceRoot = async (): Promise<string | null> => {
    try {
      return await requireWorkspaceRoot();
    } catch {
      return null;
    }
  };

  handle(
    IPC.invoke.fsRead,
    async (input: { path?: string; mimeType?: string; sessionId?: string } = {}) => {
      const requested = String(input.path ?? "").trim();
      const readingHost = host;
      const checkpointRoot = readingHost
        ? await planPreviewRoot((method, params) => readingHost.call(method, params), requested, input.sessionId)
        : null;
      let workspaceRoot: string | null = checkpointRoot;
      if (!checkpointRoot) {
        try {
          workspaceRoot = await requireWorkspaceRoot();
        } catch (error) {
          if (!isAbsolute(requested) && !isAttachmentBlobRef(requested)) {
            throw error;
          }
        }
      }
      const extraRoots = await fsExtraRoots(workspaceRoot);
      if (isAbsolute(requested) && await allowExternalPreview(input.sessionId)) {
        const target = await externalPreviewTarget(requested);
        if (!target) throw new Error("file not found or not a regular file");
        return readOpenableFile(target.path, workspaceRoot, [...extraRoots, target.root], input.mimeType);
      }
      return readOpenableFile(requested, workspaceRoot, extraRoots, input.mimeType);
    },
  );

  handle(
    IPC.invoke.fsReadImageDataUrl,
    async (input: { ref?: string; mimeType?: string } = {}) => {
      const workspaceRoot = await optionalWorkspaceRoot();
      const requested = String(input.ref ?? "").trim();
      return readOpenableImage(
        requested,
        workspaceRoot,
        await fsExtraRoots(workspaceRoot),
        input.mimeType,
      );
    },
  );

  handle(IPC.invoke.fsReveal, async (input: { path?: string; sessionId?: string } = {}) => {
    const requested = String(input.path ?? "").trim();
    const readingHost = host;
    const checkpointRoot = readingHost
      ? await planPreviewRoot((method, params) => readingHost.call(method, params), requested, input.sessionId)
      : null;
    let workspaceRoot: string | null = checkpointRoot;
    if (!checkpointRoot) {
      try {
        workspaceRoot = await requireWorkspaceRoot();
      } catch (error) {
        if (!isAbsolute(requested) && !isAttachmentBlobRef(requested)) {
          throw error;
        }
      }
    }
    const target = await resolveRealOpenablePath(
      requested,
      workspaceRoot,
      await fsExtraRoots(workspaceRoot),
    ) ?? (isAbsolute(requested) && await allowExternalPreview(input.sessionId)
      ? (await externalPreviewTarget(requested, "file"))?.path
        ?? (await externalPreviewTarget(requested, "directory"))?.path ?? null
      : null);
    if (!target) {
      throw Object.assign(new Error("path outside allowed roots"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    shell.showItemInFolder(stripWinLongPrefix(target));
    return { ok: true };
  });

  handle(IPC.invoke.fsOpen, async (input: { path?: string } = {}) => {
    const workspaceRoot = await optionalWorkspaceRoot();
    const target = resolveOpenablePath(
      String(input.path ?? ""),
      workspaceRoot,
      await fsExtraRoots(workspaceRoot),
    );
    if (!target) {
      throw Object.assign(new Error("path is not openable"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const openError = await shell.openPath(stripWinLongPrefix(target));
    if (openError) throw new Error(openError);
    return { ok: true };
  });

  handle(IPC.invoke.fsIndex, async () => {
    const root = await optionalWorkspaceRoot();
    if (!root) return { entries: [], truncated: false };
    return getWorkspaceFileIndex(root);
  });

  /**
   * Resolve a file reference from chat to a real file (D320 follow-up).
   * The renderer knows the workspace but not where a session keeps its scratch
   * files, and completion needs a filesystem walk, so every root is resolved
   * here. Root order is the product contract inside `resolveChatFileRef`: the
   * whole project first — its group's folders, primary first — session scratch
   * second, attachments last.
   */
  const recoverChatRef = createSessionLinkRecovery({
    canPreviewExternal: allowExternalPreview,
    chooseDirectory: async (ref) => {
      const picked = await dialog.showOpenDialog({
        title: `选择相对路径的根目录 / Choose base folder: ${ref}`,
        properties: ["openDirectory"],
      });
      return picked.canceled ? undefined : picked.filePaths[0];
    },
    resolve: async (ref, sessionId, only) => {
      const workspaceRoot = await optionalWorkspaceRoot();
      return resolveChatFileRef(
        ref,
        {
          allowExternalAbsolute: await allowExternalPreview(sessionId),
          project: projectRootsFor(workspaceRoot),
          scratch: await sessionScratchRoot(sessionId),
          attachments: join(dataDir, "attachments"),
        },
        only,
      );
    },
  });
  handleWithEvent(
    IPC.invoke.fsResolveRef,
    async (event,
      input: { ref?: string; sessionId?: string; interactive?: boolean; only?: ChatRefTargetKind } = {},
    ): Promise<FsChatRefResolveResult> => {
      assertMainWindowSender(event);
      const ref = String(input.ref ?? "").trim();
      if (!ref) return { match: null };
      // "show in folder" legitimately points at a folder; opening and
      // previewing still resolve readable content only.
      const only = input.only === "directory" ? "directory" : "file";
      return recoverChatRef(ref, input.sessionId, input.interactive === true, only);
    },
  );

}
