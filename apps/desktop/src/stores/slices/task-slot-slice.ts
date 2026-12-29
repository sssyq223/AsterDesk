import i18n from "i18next";
import type { PlanTaskActionRequest } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { mergeTaskSlot, taskSlotBusy } from "../../lib/task-slot";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

export function createTaskSlotSlice({ get, set, runtime }: StoreAccess & { runtime: SessionRuntime }): Pick<AppState, "resumePlanTask" | "cancelPlanTask"> {
  const pending = new Map<string, object>();
  async function act(action: "resume" | "cancel", request: PlanTaskActionRequest, signal?: AbortSignal): Promise<void> {
    const { sessionId, taskId, version } = request;
    const state = get();
    const slot = state.taskSlots[sessionId];
    if (signal?.aborted || state.activeSessionId !== sessionId || !slot ||
      slot.id !== taskId || slot.version !== version || pending.has(sessionId) ||
      taskSlotBusy(state, sessionId) ||
      (action === "resume" ? slot.phase !== "interrupted" : !["planning", "interrupted"].includes(slot.phase))) return;
    const token = {};
    pending.set(sessionId, token);
    set(current => ({ taskSlotActions: { ...current.taskSlotActions, [sessionId]: action } }));
    const generation = runtime.nextPlanSyncGeneration(sessionId);
    const visible = () => !signal?.aborted && get().activeSessionId === sessionId &&
      (!get().selectingSessionId || get().selectingSessionId === sessionId) &&
      get().sessions.some(session => session.id === sessionId);
    const unchanged = () => {
      const current = get().taskSlots[sessionId];
      return current?.id === taskId && current.version === version &&
        generation === runtime.planSyncGeneration(sessionId);
    };
    try {
      const result = await (action === "resume" ? api.plansResumeTask(request) : api.plansCancelTask(request));
      if (!visible()) return;
      // An event or another hydration may already describe the next attempt.
      // Never project the returned execution onto the old checkpoint.
      const ownsRequest = unchanged();
      if (ownsRequest) set(current => ({ taskSlots: mergeTaskSlot(current.taskSlots, sessionId, result.taskSlot) }));
      if (!result.ok && ownsRequest) get().showToast(i18n.t("taskSlot.actionFailed"), { variant: "error" });
      await Promise.all([get().restorePendingPlan(sessionId), get().refreshSessions()]);
    } catch (error) {
      if (!visible()) return;
      if (unchanged()) get().showToast(i18n.t("taskSlot.actionError", {
        error: error instanceof Error ? error.message : String(error),
      }), { variant: "error" });
      await get().restorePendingPlan(sessionId);
    } finally {
      if (pending.get(sessionId) === token) {
        pending.delete(sessionId);
        set(current => {
          const taskSlotActions = { ...current.taskSlotActions };
          delete taskSlotActions[sessionId];
          return { taskSlotActions };
        });
      }
    }
  }
  return {
    resumePlanTask: (request, signal) => act("resume", request, signal),
    cancelPlanTask: (request, signal) => act("cancel", request, signal),
  };
}
