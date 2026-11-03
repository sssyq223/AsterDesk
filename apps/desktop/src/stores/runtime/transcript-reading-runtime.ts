import { isPreservedPageAdvance } from "../../lib/transcript-reading";
import type { SessionDetail } from "@asterdesk/shared";
import type { SessionHistoryReadOptions } from "../../lib/api";
import { delegationIdForMessage } from "../../lib/subagent-panel";
import {
  EMPTY_TRANSCRIPT,
  extendTranscriptView,
  TRANSCRIPT_CONTENT_LIMIT,
  TRANSCRIPT_PAGE_SIZE,
  TRANSCRIPT_CONVERSATION_PAGE_SIZE,
  TRANSCRIPT_SEARCH_PAGE_SIZE,
  transcriptViewFromSession,
  transcriptWasRewritten,
  type TranscriptSearchTarget,
  type TranscriptView,
} from "../../lib/transcript-reading";
import type { AppState } from "../app-state";
import type { StoreAccess } from "../slices/types";

type ReadSession = (
  id: string,
  options: SessionHistoryReadOptions,
) => Promise<{ session: SessionDetail | null }>;
type ReadingActions = Pick<
  AppState,
  "navigateTranscript" | "loadTranscriptPage" | "returnToLatestTranscript"
>;

/** Read workflows publish renderer views and never write the runtime/model cache. */
export function createTranscriptReadingRuntime({ get, set }: StoreAccess, read: ReadSession) {
  let nextRequestId = 0;

  function currentView(sessionId: string): TranscriptView {
    const state = get();
    return (
      state.transcriptViews[sessionId] ?? {
        messages:
          state.activeSessionId === sessionId
            ? state.messages
            : (state.retainedTranscripts[sessionId] ?? EMPTY_TRANSCRIPT),
        messageStart: state.sessionHistory[sessionId]?.messageStart ?? 0,
        hasMoreBefore: state.sessionHistory[sessionId]?.hasMoreBefore === true,
        hasMoreAfter: false,
        focus: null,
        loading: null,
      }
    );
  }

  function publish(sessionId: string, view: TranscriptView) {
    set((state) => ({ transcriptViews: { ...state.transcriptViews, [sessionId]: view } }));
  }

  function returnToLatestTranscript(sessionId: string) {
    set((state) => {
      if (!state.transcriptViews[sessionId]) return {};
      const { [sessionId]: _released, ...transcriptViews } = state.transcriptViews;
      return {
        transcriptViews,
        ...(state.subagentPanel?.sessionId === sessionId && state.subagentPanel.searchRequestId
          ? { subagentPanel: null }
          : {}),
      };
    });
  }

  function reportError(sessionId: string, pending: TranscriptView, error: unknown) {
    if (get().transcriptViews[sessionId] !== pending) return;
    publish(sessionId, { ...pending, loading: null, pageRequest: undefined });
    if (get().activeSessionId === sessionId)
      get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
  }

  const actions: ReadingActions = {
    returnToLatestTranscript,
    navigateTranscript: async (input) => {
      const { sessionId } = input;
      if (get().activeSessionId !== sessionId) return;
      const focus: TranscriptSearchTarget = { ...input, requestId: ++nextRequestId };
      const previous: TranscriptView = { ...currentView(sessionId), loading: null, pageRequest: undefined };
      const pending: TranscriptView = { ...previous, loading: "target" };
      publish(sessionId, pending);
      try {
        const { session } = await read(sessionId, {
          messageAround: focus.messageId,
          messageLimit: TRANSCRIPT_SEARCH_PAGE_SIZE,
          contentLimit: TRANSCRIPT_CONTENT_LIMIT,
          toolContentLimit: 4096,
        });
        if (get().transcriptViews[sessionId] !== pending) return;
        if (get().activeSessionId !== sessionId) {
          returnToLatestTranscript(sessionId);
          return;
        }
        const message = session?.messages.find((candidate) => candidate.id === focus.messageId);
        if (!session || !message) throw new Error("Message no longer exists in this conversation.");
        if (message.parentToolCallId && !session.navigationParent)
          throw new Error("The task for this message no longer exists in this conversation.");
        const parent = session.navigationParent;
        set((state) => ({
          transcriptViews: {
            ...state.transcriptViews,
            [sessionId]: transcriptViewFromSession(session, focus),
          },
          ...(parent
            ? {
                subagentPanel: {
                  sessionId,
                  delegationId: delegationIdForMessage(parent),
                  searchRequestId: focus.requestId,
                },
              }
            : state.subagentPanel?.searchRequestId
              ? { subagentPanel: null }
              : {}),
        }));
      } catch (error) {
        if (get().transcriptViews[sessionId] !== pending) return;
        publish(sessionId, previous);
        if (get().activeSessionId === sessionId)
          get().showToast(error instanceof Error ? error.message : String(error), {
            variant: "error",
          });
      }
    },
    loadTranscriptPage: async (sessionId, direction) => {
      const view = currentView(sessionId);
      if (view.loading || !(direction === "before" ? view.hasMoreBefore : view.hasMoreAfter))
        return;
      const limit = view.focus ? TRANSCRIPT_SEARCH_PAGE_SIZE : TRANSCRIPT_PAGE_SIZE;
      const pageRequest = {};
      const pending: TranscriptView = { ...view, loading: direction, pageRequest };
      publish(sessionId, pending);
      try {
        const { session } = await read(sessionId, {
          messageBefore:
            direction === "before" ? view.messageStart : (view.messageEnd ?? 0) + limit,
          ...(view.focus || direction === "after"
            ? { messageLimit: limit }
            : { conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE, historyByteBudget: 512 * 1024, historyRecordBudget: 256 }),
          contentLimit: TRANSCRIPT_CONTENT_LIMIT,
          toolContentLimit: 4096,
        });
        const current = get().transcriptViews[sessionId];
        if (current?.pageRequest !== pageRequest) return;
        if (!session) throw new Error("Conversation no longer exists.");
        publish(sessionId, extendTranscriptView(current, session, direction));
      } catch (error) {
        const current = get().transcriptViews[sessionId];
        if (current?.pageRequest === pageRequest) reportError(sessionId, current, error);
      }
    },
  };

  /** One lifecycle boundary for pane eviction, new turns, and authoritative edits. */
  function reconcile(state: AppState, previous: AppState) {
    for (const [id, view] of Object.entries(state.transcriptViews)) {
      const evicted = !state.retainedSessionIds.includes(id);
      const started =
        (view.focus || view.loading === "target") &&
        state.runningSessions[id] &&
        !previous.runningSessions[id];
      const pageAdvanced = state.messages !== previous.messages &&
        state.activeSessionId === id && previous.activeSessionId === id &&
        isPreservedPageAdvance(view, previous.messages, state.messages);
      if (view.preservedPageHead && state.messages !== previous.messages && state.activeSessionId === id) {
        publish(id, { ...view, preservedPageHead: undefined });
      }
      const rewritten =
        state.activeSessionId === id &&
        previous.activeSessionId === id &&
        !state.runningSessions[id] &&
        !previous.runningSessions[id] &&
        state.messages !== previous.messages &&
        !pageAdvanced && transcriptWasRewritten(previous.messages, state.messages);
      if (evicted || started || rewritten) returnToLatestTranscript(id);
    }
  }

  return { actions, reconcile };
}
