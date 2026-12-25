import { IPC, type ContextCardActionRequest, type ContextCardGroup } from "@asterdesk/shared";
import { invoke } from "../../lib/api";

export type { ContextCardGroup };
export type CardSelection = { sessionId: string; projectPath: string | null };
type Refresh = { sessionId: string; cards: { pluginId: string; id: string }[] };

export function publishCardSelection(selection: CardSelection | null) {
  return invoke<{ ok: true }>(IPC.invoke.pluginSessionActive, selection);
}

export function readContextCards(sessionId: string) {
  return invoke<ContextCardGroup[]>(IPC.invoke.pluginContextCardsRead, sessionId);
}

export function runContextCardAction(sessionId: string, group: ContextCardGroup, itemId?: string) {
  const request: ContextCardActionRequest = {
    sessionId, pluginId: group.pluginId, id: group.id, generation: group.generation,
    ...(itemId !== undefined && { itemId }),
  };
  return invoke<void>(IPC.invoke.pluginContextCardAction, request);
}

export function onContextCardsChanged(listener: (payload: Refresh) => void): () => void {
  if (!window.piDesktop?.on) return () => undefined;
  return window.piDesktop.on(IPC.event.pluginContextCardsChanged, payload => listener(payload as Refresh));
}
