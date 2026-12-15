import type { Ref } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, CircleAlert, ListTodo } from "lucide-react";
import { canAcceptAssistantTask, type AssistantTaskView } from "@asterdesk/shared";
import { Button } from "./ui";

export function isOpenAssistantTask(task: AssistantTaskView) {
  return task.state !== "completed" && task.state !== "cancelled";
}

/** A review assignment is not yet a review receipt, and neither implies acceptance. */
export function assistantTaskStatusKey(task: AssistantTaskView) {
  if (canAcceptAssistantTask(task)) return "assistantPanel.awaitingAcceptance";
  if (task.phase === "review" && (task.state === "selecting" || task.state === "dispatching")) {
    return "assistantPanel.arrangingReview";
  }
  return `assistantPanel.taskState.${task.state}`;
}

type Props = {
  tasks: readonly AssistantTaskView[];
  onOpen: (taskId?: string) => void;
  triggerRef: Ref<HTMLButtonElement>;
};

/** Keep one stable button outside the transcript as the owner updates its snapshot. */
export function AssistantTaskCard({ tasks, onOpen, triggerRef }: Props) {
  const { t } = useTranslation();
  const active = tasks.filter(isOpenAssistantTask);
  const task = active.find(item => item.state === "needs_confirmation") ?? active[0];
  if (!task) {
    return <Button ref={triggerRef} type="button" aria-haspopup="dialog" onClick={() => onOpen()}>
      {t("assistantPanel.title")}
    </Button>;
  }

  const status = t(assistantTaskStatusKey(task));
  const more = active.length - 1;
  const label = more
    ? t("assistantPanel.openTaskWithMore", { title: task.title, status, count: more })
    : t("assistantPanel.openTask", { title: task.title, status });
  const Icon = task.state === "needs_confirmation" ? CircleAlert : ListTodo;
  return <button
    ref={triggerRef}
    type="button"
    className="assistant-task-card"
    data-state={task.state}
    aria-label={label}
    title={label}
    aria-haspopup="dialog"
    onClick={() => onOpen(task.id)}
  >
    <Icon size={15} aria-hidden="true" />
    <span className="assistant-task-card-title">{task.title}</span>
    <span className="assistant-task-card-status" aria-live="polite">{status}</span>
    {more > 0 && <span className="assistant-task-card-count">{t("assistantPanel.moreCount", { count: more })}</span>}
    <ChevronRight size={13} aria-hidden="true" />
  </button>;
}
