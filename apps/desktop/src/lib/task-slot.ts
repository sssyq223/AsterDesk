import type { PlanTaskSlot } from "@asterdesk/shared";
import { isActivePlanExecution } from "./plan-mode-state";
import type { AppState } from "../stores/app-state";

export function staleTaskSlot(current: PlanTaskSlot | null | undefined, incoming: PlanTaskSlot | null | undefined): boolean {
  return Boolean(current && incoming && current.id === incoming.id && incoming.version < current.version);
}

export function mergeTaskSlot(slots: AppState["taskSlots"] = {}, sessionId: string, incoming: PlanTaskSlot | null | undefined): AppState["taskSlots"] {
  if (incoming === undefined || (incoming && incoming.sessionId !== sessionId) || staleTaskSlot(slots[sessionId], incoming)) return slots;
  return { ...slots, [sessionId]: incoming };
}

/** A released slot must not make a historical execution look active. */
export function activeTaskExecution(state: Pick<AppState, "taskSlots" | "planCheckpoints">, sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  const slot = state.taskSlots?.[sessionId];
  return slot === undefined ? isActivePlanExecution(state.planCheckpoints[sessionId])
    : slot?.phase === "queued" || slot?.phase === "running";
}

/** Only the parent session's turn blocks these controls, not background Tasks. */
export function taskSlotBusy(state: Pick<AppState, "runningSessions" | "pendingPlans" | "pendingPermissions" | "pendingAsks" | "manualCompactions">, sessionId: string): boolean {
  return Boolean(state.runningSessions[sessionId] || state.manualCompactions?.[sessionId] ||
    state.pendingPlans[sessionId]?.status === "pending" ||
    state.pendingPermissions[sessionId]?.length || state.pendingAsks[sessionId]?.length);
}
