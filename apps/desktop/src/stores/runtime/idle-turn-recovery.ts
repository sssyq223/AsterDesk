import type { AgentStatus } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { clearSessionAsks } from "../../lib/pending-asks";
import { clearRootPermissions } from "../../lib/pending-permissions";
import { isActivePlanExecution } from "../../lib/plan-mode-state";
import type { AppState } from "../app-state";
import type { StoreGet } from "../slices/types";

// Drop the live transcript clock and release Send in the same store write.
// Keep the durable context estimate; a terminal edge is not a ledger reset.
export function releaseTurnState(state: AppState, sessionId: string) {
  const status = state.agentStatuses[sessionId];
  return {
    ...(state.activeSessionId === sessionId ? { isRunning: false } : {}),
    runningSessions: { ...state.runningSessions, [sessionId]: false },
    agentStatuses: status ? {
      ...state.agentStatuses,
      [sessionId]: { ...status, isRunning: false, currentTurnId: undefined,
        turnStartedAt: undefined, activity: undefined, modelSwitch: undefined },
    } : state.agentStatuses,
    pendingPermissions: clearRootPermissions(state.pendingPermissions, sessionId),
    pendingAsks: clearSessionAsks(state.pendingAsks, sessionId),
  };
}

function idle(status: AgentStatus) {
  return status.isRunning === false && !status.activity && !status.runningSubagents &&
    !status.pendingToolConfirmations;
}

// The runtime emits a turn-scoped idle snapshot immediately before agent_end.
// A model turn_end alone is not terminal: tools and retries can still follow.
export function createIdleTurnRecovery(get: StoreGet, release: (id: string, turnId: string) => void) {
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout> }>();
  function cancel(id: string) {
    const check = pending.get(id);
    if (check) clearTimeout(check.timer);
    pending.delete(id);
  }

  function observe(id: string, turnId: string) {
    cancel(id);
    const snapshot = get().agentStatuses[id];
    if (!snapshot || snapshot.sessionId !== id || snapshot.currentTurnId || !idle(snapshot) ||
        !get().runningSessions[id]) return;

    const check = { timer: setTimeout(() => void confirm(), 1500) };
    pending.set(id, check);
    function ownsCheck() {
      const state = get();
      return pending.get(id) === check && state.agentStatuses[id] === snapshot &&
        state.runningSessions[id] && !state.manualCompactions?.[id] &&
        !isActivePlanExecution(state.planCheckpoints?.[id]);
    }
    async function confirm(retry = true) {
      const timer = check.timer;
      try {
        if (!ownsCheck()) return;
        let live: AgentStatus;
        try {
          live = (await api.getStatus(id)).status;
        } catch {
          if (ownsCheck()) {
            if (retry) {
              check.timer = setTimeout(() => void confirm(false), 3000);
              return;
            }
            console.warn("Idle turn verification unavailable");
          }
          return;
        }
        // Unlike the idle event, a direct read can retain the last turn ID.
        if (!ownsCheck() || live.sessionId !== id || !idle(live) ||
            (live.currentTurnId && live.currentTurnId !== turnId)) return;
        release(id, turnId);
      } finally {
        if (pending.get(id) === check && check.timer === timer) pending.delete(id);
      }
    }
  }
  return { observe, cancel };
}
