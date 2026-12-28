import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import { taskSlotBusy } from "../lib/task-slot";
import { isActivePlanExecution } from "../lib/plan-mode-state";
import { GoalStatusBar } from "./GoalStatusBar";
import { IconListChecks, IconTarget } from "./icons";
import "../styles/task-slot.css";

/** One shared contract-task surface; existing live Goal controls remain intact. */
export function PlanTaskStatusBar() {
  const { t } = useTranslation();
  const sessionId = useAppStore(state => state.activeSessionId);
  const slot = useAppStore(state => sessionId ? state.taskSlots[sessionId] : undefined);
  const checkpoint = useAppStore(state => sessionId ? state.planCheckpoints[sessionId] : undefined);
  const action = useAppStore(state => sessionId ? state.taskSlotActions[sessionId] : undefined);
  const busy = useAppStore(state => sessionId ? taskSlotBusy(state, sessionId) : false);
  const resume = useAppStore(state => state.resumePlanTask);
  const cancel = useAppStore(state => state.cancelPlanTask);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => { controller.abort(); if (lifetime.current === controller) lifetime.current = null; };
  }, [sessionId]);

  if (slot === null) {
    // Preserve the completed Goal receipt, but never revive historical controls.
    return checkpoint?.kind === "goal" && checkpoint.executionState === "completed"
      ? <GoalStatusBar /> : null;
  }
  if (!slot) return <GoalStatusBar />;
  const matchingCheckpoint = checkpoint?.id === slot.proposalId ? checkpoint : undefined;
  if (slot.kind === "goal" && (slot.phase === "running" || slot.phase === "queued") &&
    matchingCheckpoint?.executionId === slot.executionId && isActivePlanExecution(matchingCheckpoint)) {
    return <GoalStatusBar />;
  }
  const request = { sessionId: slot.sessionId, taskId: slot.id, version: slot.version };
  const disabled = busy || Boolean(action);
  return (
    <section className="goal-status-bar task-slot-bar" aria-label={t("taskSlot.region")} aria-busy={Boolean(action)} data-task-phase={slot.phase}>
      <span className="goal-status-icon" aria-hidden="true">{slot.kind === "goal" ? <IconTarget size={14} /> : <IconListChecks size={14} />}</span>
      <div className="task-slot-copy" role="status" aria-live="polite">
        <strong>{t(slot.kind === "goal" ? "chat.modeGoal" : "chat.modePlan")}</strong>
        <span>{t(`taskSlot.phases.${slot.phase}`)}</span>
        {matchingCheckpoint?.title ? <span className="task-slot-title" title={matchingCheckpoint.title}>{matchingCheckpoint.title}</span> : null}
      </div>
      <div className="task-slot-actions">
        {slot.phase === "interrupted" ? <button type="button" disabled={disabled} onClick={() => void resume(request, lifetime.current?.signal)}>{t(action === "resume" ? "taskSlot.resuming" : "taskSlot.continue")}</button> : null}
        {slot.phase === "planning" || slot.phase === "interrupted" ? <button type="button" disabled={disabled} onClick={() => void cancel(request, lifetime.current?.signal)}>{t(action === "cancel" ? "taskSlot.cancelling" : "taskSlot.cancel")}</button> : null}
      </div>
    </section>
  );
}
