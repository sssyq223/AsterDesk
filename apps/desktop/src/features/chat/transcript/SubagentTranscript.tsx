import { memo, useContext, useMemo } from "react";
import type { UiMessage } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import type { SubagentRun } from "../../../lib/assistant-turns";
import { subagentTranscriptEntries } from "../../../lib/subagent-transcript";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import { useToolMessageDetail } from "../../../hooks/use-tool-message-detail";
import { ActivityGroup } from "./ActivityGroup";
import { StreamingAssistantMessage } from "./StreamingAssistantMessage";
import { AssistantErrorMessage } from "./shared";

/** Full briefs, unlike folded tool payloads, are visible conversation content. */
function TaskBrief({ source, fallback }: { source: UiMessage; fallback: string }) {
  const sessionId = useContext(ToolDetailSessionContext);
  const detail = useToolMessageDetail(sessionId ?? undefined, source, true);
  const { t } = useTranslation();
  const args = detail.message.toolArgs as { task?: unknown } | undefined;
  const text = typeof args?.task === "string" ? args.task : fallback;
  return <div className="message-row user">
    <div className="message-col"><div className="message-line"><div className="message-bubble">
      <div className="message-user-text selectable">{text}</div>
      {detail.error ? <div role="alert">{detail.error}
        <button type="button" onClick={detail.retry}>{t("search.retry")}</button>
      </div> : null}
    </div></div></div>
  </div>;
}

/** The delegate owns its messages, but not a separate rendering language.
 * Reuse ordinary activity disclosure, transient thinking and Markdown. */
export const SubagentTranscript = memo(function SubagentTranscript({ run, isActive }: {
  run: SubagentRun;
  isActive: boolean;
}) {
  const entries = useMemo(() => subagentTranscriptEntries(run), [run]);
  const lastEntry = entries.at(-1);
  return <div className="thread-content subagent-transcript">
    {entries.map((entry) => {
      if (entry.kind === "compaction") return null;
      if (entry.kind === "assistant-error") {
        return <AssistantErrorMessage key={entry.message.id} message={entry.message} />;
      }
      if (entry.kind === "message" && entry.message.role === "user") {
        const task = run.tasks?.find(task => `delegate-task-${task.id}` === entry.message.id);
        return <TaskBrief key={entry.message.id} source={task ?? entry.message} fallback={entry.message.content} />;
      }
      if (entry.kind === "message") {
        return <StreamingAssistantMessage key={entry.message.id} message={entry.message} isActive={false} />;
      }
      const active = isActive && entry === lastEntry;
      const latestActivity = active ? entry.parts.findLast(part => part.kind === "activity") : undefined;
      const responseStarted = entry.parts.at(-1)?.kind === "message";
      return <div key={entry.id} className="message-row assistant assistant-turn" data-turn-settled={!active ? "true" : undefined}>
        <div className="message-col"><div className="turn-process"><div className="turn-process-body">
          {entry.parts.map(part => part.kind === "activity" ? (
            <div className="turn-process-step" key={`activity-${part.items[0].message.id}`}>
              <ActivityGroup embedded items={part.items} endedAt={part.endedAt}
                isActive={part === latestActivity} turnActive={active && part === latestActivity}
                responseStarted={responseStarted} />
            </div>
          ) : part.kind === "message" ? (
            <div className="turn-process-step" key={part.message.id}>
              <StreamingAssistantMessage message={part.message} isActive={active} />
            </div>
          ) : null)}
        </div></div></div>
      </div>;
    })}
  </div>;
});
