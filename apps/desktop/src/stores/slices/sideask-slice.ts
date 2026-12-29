import i18n from "i18next";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { SessionCoordination } from "../runtime/session-coordination";
import type { StoreAccess } from "./types";
import { transcriptViewMessages } from "../../lib/transcript-reading";

/** A SideAsk observes the existing background transcript, never the navigation slot. */
export function createSideAskSlice({
  get,
  set,
  runtime,
  rememberSessionCompactions,
}: StoreAccess & {
  runtime: SessionRuntime;
  rememberSessionCompactions: SessionCoordination["rememberSessionCompactions"];
}): Pick<AppState, "openSideAskPanel" | "closeSideAskPanel" | "loadSideAskTranscript"> {
  return {
    openSideAskPanel: (messageId, options) => {
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || !messageId) return;
      if (!options?.childId) {
        const message = transcriptViewMessages(
          state.messages,
          state.transcriptViews[sessionId],
        ).find((row) => row.id === messageId);
        if (!message || message.role !== "assistant" || message.status === "streaming") {
          state.showToast(i18n.t("chat.forkTargetMissing"), { variant: "error" });
          return;
        }
      }
      set({ sideAskPanelTarget: { sessionId, messageId, ...options } });
      get().openWorkPanelTabForSession(sessionId, { id: "sideask", kind: "sideask" });
    },
    closeSideAskPanel: () => get().closeWorkPanelTab("sideask"),
    loadSideAskTranscript: async (id) => {
      const target = get().sideAskPanelTarget;
      if (target?.childId !== id) return;
      const cached = runtime.sessionTranscriptCache.get(id);
      if (cached)
        set((state) => ({ retainedTranscripts: { ...state.retainedTranscripts, [id]: cached } }));
      const detail = await runtime.loadSessionDetail(id, {
        conversationLimit: 10,
        contentLimit: 64 * 1024,
        toolContentLimit: 4096,
        foldedToolDetails: true,
      });
      const state = get();
      if (
        state.sideAskPanelTarget !== target ||
        state.activeSessionId !== target.sessionId ||
        detail.superseded
      )
        return;
      if (!detail.session) throw new Error(i18n.t("chat.forkTargetMissing"));
      rememberSessionCompactions(id, detail.session);
      const messages = runtime.sessionTranscriptCache.get(id) ?? detail.session.messages;
      set((current) => ({
        retainedTranscripts: { ...current.retainedTranscripts, [id]: messages },
      }));
      await get().restorePendingPlan(id);
    },
  };
}
