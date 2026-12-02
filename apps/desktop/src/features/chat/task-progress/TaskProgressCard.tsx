import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Circle, CirclePause, ListChecks } from "lucide-react";
import type { TaskProgressSnapshot } from "@asterdesk/shared";
import { currentProgressStep, progressStageKey, type ProgressState } from "./model";
import "./task-progress.css";

export function ProgressStages({ snapshot, state }: { snapshot: TaskProgressSnapshot; state: ProgressState }) {
  const { t } = useTranslation();
  const live = state === "active";
  return <ol className="task-progress-stages" tabIndex={0} aria-label={t("chat.taskProgress.stages")}>
    {snapshot.steps.map(step => {
      const current = step.status === "in_progress" || step.status === "blocked";
      const paused = step.status === "in_progress" && !live;
      const Icon = step.status === "completed" ? CheckCircle2 : paused || step.status === "blocked" ? CirclePause : Circle;
      return <li key={step.id} className={`task-progress-step is-${step.status}`} aria-current={current ? "step" : undefined}>
        {step.status === "in_progress" && live
          ? <span className="task-progress-activity" aria-hidden="true"><i /><i /><i /><i /></span>
          : <Icon size={18} aria-hidden="true" />}
        <span className="task-progress-step-label">{step.label}</span>
        <span className="task-progress-step-state">{t(`chat.taskProgress.${paused ? state : step.status}`)}</span>
      </li>;
    })}
  </ol>;
}

export function TaskProgressCard({ snapshot, state }: {
  snapshot: TaskProgressSnapshot;
  state: ProgressState;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const panelId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = hovered || focused;
  const completed = snapshot.steps.filter(step => step.status === "completed").length;
  const countLabel = t("chat.taskProgress.completedCount", { completed, total: snapshot.steps.length });
  const current = currentProgressStep(snapshot);
  const stateLabel = t(`chat.taskProgress.${state}`);
  // The collapsed row carries no count or lifecycle text. A stage that is
  // actually running shows the same activity effect as the stage list, so the
  // trigger never repeats the localized "in progress" wording.
  const running = state === "active" && current?.status === "in_progress";


  useEffect(() => {
    if (!open) return;
    const close = () => {
      setFocused(false);
      setHovered(false);
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  return <div ref={root} className="task-progress-card" data-progress-state={state}
    onPointerEnter={event => {
      if (event.pointerType !== "touch") setHovered(true);
    }}
    onPointerLeave={() => setHovered(false)}
    onFocus={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused(true);
    }}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
    }}>
    <button ref={trigger} type="button" className="task-progress-trigger" aria-expanded={open} aria-controls={panelId}
      aria-label={`${t("chat.taskProgress.label")}: ${current?.label ?? snapshot.title}. ${countLabel}. ${stateLabel}`}>
      <ListChecks size={15} aria-hidden="true" />
      <span className="task-progress-current">{current?.label ?? snapshot.title}</span>
      {running ? <span className="task-progress-activity" aria-hidden="true"><i /><i /><i /><i /></span> : null}
    </button>
    <section ref={panel} id={panelId} className="task-progress-popover" role="region"
      aria-label={t("chat.taskProgress.stages")} hidden={!open} inert={!open}>
      <div className="task-progress-heading">
        <strong>{snapshot.title}</strong>
      </div>
      <ProgressStages snapshot={snapshot} state={state} />
      <div className="task-progress-footer"><span>{stateLabel}</span><span>{countLabel}</span></div>
      {snapshot.status !== "active" && snapshot.reason ? <p className="task-progress-reason selectable">{snapshot.reason}</p> : null}
    </section>
  </div>;
}
