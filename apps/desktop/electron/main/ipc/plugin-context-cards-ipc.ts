import type { IpcMainInvokeEvent, WebFrameMain } from "electron";
import { IPC } from "@asterdesk/shared";
import { createPluginContextCards, invalidateContextCardScope, localId } from "../plugin-context-cards";
import type { PluginUiIpcDependencies } from "./plugin-ui-ipc";

type Dependencies = Pick<PluginUiIpcDependencies,
  "registrar" | "plugins" | "currentWorkspacePath" | "pluginActiveInProject" | "getUpdaterLocale">;

function denied(): never {
  throw Object.assign(new Error("Context cards require the current shell frame"), { errorCode: "PERMISSION_DENIED" });
}

/** Only the shell publishes selection. Neither a read nor a plugin refresh may select a session. */
export function registerPluginContextCardsIpc({ registrar, plugins, currentWorkspacePath, pluginActiveInProject, getUpdaterLocale }: Dependencies) {
  let selected: { id: string; projectPath: string | null; frame: WebFrameMain; live: () => boolean } | null = null;
  const selection = () => selected?.live() ? selected : null;
  const cards = createPluginContextCards({
    plugins, currentWorkspacePath, pluginActiveInProject, selection, locale: getUpdaterLocale,
    sendRefresh: (sessionId, cards) => selection()?.frame.send(IPC.event.pluginContextCardsChanged, { sessionId, cards }),
  });
  plugins.setServices({ refreshContextCard: cards.refresh });
  const shellFrame = (event: IpcMainInvokeEvent) => {
    registrar.assertMainWindowSender(event);
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || frame.url !== event.sender.getURL()) denied();
    return frame;
  };
  let detach: (() => void) | undefined;
  function clear() {
    detach?.();
    detach = undefined;
    selected = null;
    cards.selectionChanged();
  }
  // Publication is synchronous and ordered on a single renderer IPC channel.
  // Invalidate even if a navigation reuses the same WebFrameMain.
  registrar.handleWithEvent(IPC.invoke.pluginSessionActive, async (event, input: unknown) => {
    const frame = shellFrame(event);
    clear();
    if (input === null) return { ok: true };
    if (!input || typeof input !== "object" || !("sessionId" in input) || !localId(input.sessionId) ||
        !("projectPath" in input) || (input.projectPath !== null && (typeof input.projectPath !== "string" ||
        !input.projectPath.trim() || input.projectPath.length > 32768 || input.projectPath.startsWith("remote-project:")))) {
      throw Object.assign(new Error("Invalid local session selection"), { errorCode: "INVALID_ARGUMENT" });
    }
    const { sender } = event;
    const live = () => !sender.isDestroyed() && sender.mainFrame === frame && frame.url === sender.getURL();
    selected = { id: input.sessionId, projectPath: input.projectPath, frame, live };
    sender.once("did-navigate", clear);
    sender.once("render-process-gone", clear);
    sender.once("destroyed", clear);
    detach = () => {
      sender.off("did-navigate", clear);
      sender.off("render-process-gone", clear);
      sender.off("destroyed", clear);
    };
    return { ok: true };
  });
  registrar.handleWithEvent(IPC.invoke.pluginContextCardsRead, async (event, sessionId: unknown) => {
    const frame = shellFrame(event);
    return cards.read(sessionId, () => selection()?.frame === frame);
  });
  registrar.handleWithEvent(IPC.invoke.pluginContextCardAction, async (event, request: unknown) => {
    if (shellFrame(event) !== selection()?.frame) denied();
    await cards.act(request);
  });
  return (pluginId: string) => invalidateContextCardScope(plugins.getLoaded(pluginId));
}
