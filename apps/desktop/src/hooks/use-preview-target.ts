import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import { api } from "../lib/api";
import { isHtmlFilePath, toWorkspaceRel, type ChatPreviewTarget } from "../lib/chat-links";
import { openHttpUrl } from "../lib/open-http-url";
import {
  BROWSER_PLUGIN_TAB,
  FILE_MANAGER_PLUGIN_TAB,
  fileManagerPluginTab,
  hasPluginView,
} from "../lib/work-panel-tabs";

/**
 * Open one target the transcript named.
 *
 * A file never opens its own path directly. It goes through the same
 * completion the message body uses (`useOpenChatFileRef`, ADR 0262), so the
 * surface that named the file stops deciding where it shows: a tool row's
 * summary and a tool result's file/match list land in the bundled file view on
 * a project file exactly like a chat chip, and fall back the same way when the
 * view, the file, or the reference is not there. One opener for the whole
 * transcript is also what keeps a shorthand honest — a click opens the file
 * that matched, or reports that nothing did. HTTP(S) URLs follow the Link
 * open destination setting.
 */
export function useOpenPreviewTarget() {
  const openFileRef = useOpenChatFileRef();
  return useCallback(
    (target: ChatPreviewTarget) =>
      target.kind === "file" ? openFileRef(target.path) : openHttpUrl(target.url),
    [openFileRef],
  );
}

/** Dot-relative references resolve against the markdown file being viewed. */
function isDotRelative(path: string): boolean {
  return path.startsWith("./") || path.startsWith("../");
}

/**
 * Open a file reference the conversation mentioned.
 *
 * The reference is completed in the main process first, because the token is
 * routinely a shorthand: an agent that works on `/root/dir/openimage.js` names
 * only `openimage.js` in its reply, and the open project answers before the
 * session's own scratch store does.
 *
 * For source viewing, a file in the project's primary folder travels as a
 * project-relative path. A sibling project folder (ADR 0249), scratch file or
 * attachment uses an absolute path.
 *
 * Project and current-session scratch HTML pages go to the side browser with
 * the matched absolute path, so the host can classify even overlapping roots.
 * If the Browser view is unavailable, these pages follow the source-view path.
 * A reference that matches nothing says so instead of opening an empty panel.
 */
export function useOpenChatFileRef() {
  const { t } = useTranslation();

  return useCallback(
    (path: string, baseDir?: string, mimeType?: string) => {
      // This is an action, not rendered state. Thousands of retained file links
      // must not subscribe to navigation just to obtain their click-time owner.
      const state = useAppStore.getState();
      const workspacePath = state.workspace?.path ?? null;
      const sessionId = state.activeSessionId;
      const sessionProjectPath = state.sessions.find((session) => session.id === sessionId)?.projectPath;
      const raw = String(path ?? "").trim();
      if (!raw) return;
      // `./x` and `../x` are the one shape the caller resolves better than the
      // main process can: the base is the markdown file on screen, which only
      // the caller knows. Everything else is completed against the roots.
      const anchored = isDotRelative(raw)
        ? toWorkspaceRel(raw, workspacePath, baseDir)
        : null;
      void (async () => {
        let match = null;
        try {
          const result = await api.fsResolveRef(anchored ?? raw, sessionId, true);
          if (result.cancelled) return;
          match = result.match;
        } catch {
          match = null;
        }
        const current = useAppStore.getState();
        // Moving a session updates its project binding even if the visible
        // workspace and the active session ID haven't changed yet.
        if (current.activeSessionId !== sessionId
          || (current.workspace?.path ?? null) !== workspacePath
          || current.sessions.find((session) => session.id === sessionId)?.projectPath !== sessionProjectPath) {
          return;
        }
        const { openFileInWorkPanel: openFile, openUrlInWorkPanel: openUrl,
          openWorkPanelTab: openTab, showToast } = current;
        if (!match) {
          showToast(t("chat.fileRefMissing", { name: raw }), {
            variant: "error",
          });
          return;
        }
        if ((match.root === "workspace" || match.root === "scratch")
          && isHtmlFilePath(match.absolutePath)
          && hasPluginView(current.pluginViews, BROWSER_PLUGIN_TAB)) {
          openUrl(match.absolutePath);
          return;
        }
        if (match.root === "workspace") {
          // A project group can hold several folders, and a relative path always
          // means the primary one, so a file from a sibling folder travels by its
          // absolute path and the file view switches to that folder (ADR 0263).
          const inPrimary = match.projectRoot ? match.projectRoot.primary : true;
          const target = inPrimary ? match.relativePath : match.absolutePath;
          if (hasPluginView(current.pluginViews, FILE_MANAGER_PLUGIN_TAB)) {
            openTab(fileManagerPluginTab(target));
            return;
          }
          openFile(target, mimeType);
          return;
        }
        openFile(match.absolutePath, mimeType);
      })();
    },
    [t],
  );
}

/**
 * Reveal a file reference from the transcript in the operating system's file
 * manager. Chat references are resolved before revealing for the same reason
 * they are resolved before opening: assistants often name only a leaf file,
 * while the real file can live in a nested project folder, a sibling project
 * root, or the session scratch directory.
 */
export function useRevealChatFileRef() {
  const { t } = useTranslation();
  const workspacePath = useAppStore((s) => s.workspace?.path ?? null);
  const sessionId = useAppStore((s) => s.activeSessionId);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (path: string, baseDir?: string) => {
      const raw = String(path ?? "").trim();
      if (!raw) return;
      const anchored = isDotRelative(raw)
        ? toWorkspaceRel(raw, workspacePath, baseDir)
        : null;
      void (async () => {
        try {
          // "Show in folder" may point at a folder itself, so ask for a
          // directory target first; fall back to a file for links that name
          // something readable, then to the raw absolute path so a folder
          // outside every known root still opens where the user asked.
          // No interactive picker: revealing is a direct navigation. A
          // reference the roots cannot resolve is retried as the raw path
          // instead of asking the user to re-base it.
          const result = await api.fsResolveRef(anchored ?? raw, sessionId, false, "directory");
          if (result.cancelled || useAppStore.getState().activeSessionId !== sessionId) return;
          const relative = result.match?.absolutePath
            ?? (await api.fsResolveRef(anchored ?? raw, sessionId, false, "file"))?.match?.absolutePath;
          if (relative) {
            await api.fsReveal(relative, sessionId);
            return;
          }
          await api.fsReveal(raw, sessionId);
        } catch {
          showToast(t("chat.fileRefMissing", { name: raw }), {
            variant: "error",
          });
        }
      })();
    },
    [sessionId, showToast, t, workspacePath],
  );
}
