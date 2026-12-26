import { api, type SessionsChangedEvent } from "../../lib/api";
import { releaseSessionPane } from "../../lib/session-panes";
import { TRANSCRIPT_CONVERSATION_PAGE_SIZE } from "../../lib/transcript-reading";
import type { AppState } from "../app-state";
import type { SessionSliceDependencies } from "../slices/session-slice";

/** Imports, archive notifications and explicit navigation have their own shell flow. */
export function refreshPluginSessionChange(
  { reason, sessionId }: SessionsChangedEvent,
  store: Pick<AppState, "refreshSessions" | "refreshSessionTranscript" | "forgetDeletedSession">,
  suggestions: { clear(filter: { sessionId: string }): void },
): Promise<void> | undefined {
  switch (reason) {
    case "plugin.session.rename":
    case "plugin.session.setAutoTitle":
      return store.refreshSessions();
    case "plugin.session.appendMessage":
    case "plugin.session.replaceMessages":
    case "plugin.session.deleteMessage":
    case "plugin.session.truncateFrom":
    case "plugin.session.delete": {
      // A legacy event without an identity is a catalog invalidation only.
      if (typeof sessionId !== "string" || !sessionId.trim()) return store.refreshSessions();
      suggestions.clear({ sessionId });
      if (reason === "plugin.session.delete") {
        store.forgetDeletedSession(sessionId);
        return store.refreshSessions();
      }
      // Fence old reads before waiting for the coalesced catalog request.
      return Promise.all([store.refreshSessionTranscript(sessionId), store.refreshSessions()])
        .then(() => undefined);
    }
    default:
      return undefined;
  }
}

/** Reload an idle visible page without any of selectSession's navigation side effects. */
export async function refreshSessionTranscript(
  { get, set, runtime, withoutRecordKey, rememberSessionCompactions }: Pick<
    SessionSliceDependencies, "get" | "set" | "runtime" | "withoutRecordKey" | "rememberSessionCompactions"
  >,
  id: string,
): Promise<void> {
  const busy = (state: AppState) => state.sessionDeletionStates[id] === "deleted" ||
    state.runningSessions[id] || state.agentStatuses[id]?.isRunning ||
    (state.activeSessionId === id && state.isRunning) || runtime.optimisticUserMessageIds(id).size > 0;
  const before = get();
  if (busy(before)) return;
  const current = runtime.invalidateSessionTranscript(id);
  const visible = before.activeSessionId === id;
  // Keep the current frame mounted while reloading, but do not allow a switch
  // to paint it from either the retained pane or the runtime cache.
  set(state => ({
    ...(visible ? { retainedTranscripts: withoutRecordKey(state.retainedTranscripts, id) }
      : releaseSessionPane(state, id)),
    sessionHistory: withoutRecordKey(state.sessionHistory, id),
    sessionCompactions: withoutRecordKey(state.sessionCompactions, id),
    transcriptViews: withoutRecordKey(state.transcriptViews, id),
    ...(state.subagentPanel?.sessionId === id ? { subagentPanel: null } : {}),
  }));
  if (!visible) return;
  const { session } = await api.getSession(id, {
    conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE,
    contentLimit: 64 * 1024,
    toolContentLimit: 4096,
    foldedToolDetails: true,
  });
  const state = get();
  if (session?.id !== id || !current() || state.activeSessionId !== id ||
      state.messages !== before.messages || busy(state)) return;
  set({
    messages: session.messages,
    sessionHistory: {
      ...state.sessionHistory,
      [id]: {
        messageStart: session.messageStart ?? 0,
        hasMoreBefore: session.hasMoreBefore === true,
        contentLimited: true,
      },
    },
  });
  rememberSessionCompactions(id, session);
}
