import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ListChecks } from "lucide-react";
import { isTaskProgressEnabled } from "@asterdesk/shared";
import { useAppStore } from "../../../stores/app-store";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import { terminalProgressHistory } from "./model";
import { ProgressStages } from "./TaskProgressCard";

export function TaskProgressHistory({ parts, currentTaskId }: {
  parts: readonly AssistantTurnPart[];
  currentTaskId: string | undefined;
}) {
  const { t } = useTranslation();
  const enabled = useAppStore(state => isTaskProgressEnabled(state.plugins, state.workspace?.path));
  const history = useMemo(() => terminalProgressHistory(parts.flatMap(part =>
    part.kind === "activity" ? part.items.map(item => item.message) : [],
  ), currentTaskId), [parts, currentTaskId]);
  if (!enabled) return null;
  return history.map(({ snapshot, messageId }) => {
    const completed = snapshot.steps.filter(step => step.status === "completed").length;
    return <details key={snapshot.taskId} className="task-progress-history" data-message-id={messageId}>
      <summary>
        <ListChecks size={14} aria-hidden="true" />
        <span className="task-progress-history-title">{snapshot.title}</span>
        <span>{t(`chat.taskProgress.${snapshot.status}`)}</span>
        <span>{t("chat.taskProgress.count", { completed, total: snapshot.steps.length })}</span>
      </summary>
      <ProgressStages snapshot={snapshot} state={snapshot.status} />
      {snapshot.reason ? <p className="task-progress-reason selectable">{snapshot.reason}</p> : null}
    </details>;
  });
}
