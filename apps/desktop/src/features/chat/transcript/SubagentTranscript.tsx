import { memo, useCallback, useState, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { CompactionRow } from "./AssistantTurn";
import { delegateMarks } from "../../../lib/subagent-compaction";
import type { ContextCompactionMark, UiMessage } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import type { AssistantTurnEntry, SubagentRun } from "../../../lib/assistant-turns";
import { projectSubagentTurn, subagentTranscriptEntries } from "../../../lib/subagent-transcript";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import { useToolMessageDetail } from "../../../hooks/use-tool-message-detail";
import { useAppStore } from "../../../stores/app-store";
import {
  isFailedAssistantPart, resolveThinkingDisplayMode,
} from "../../../lib/turn-process";
import { ActivityGroup } from "./ActivityGroup";
import { StreamingAssistantMessage } from "./StreamingAssistantMessage";
import { AssistantErrorMessage } from "./shared";
import { TurnProcess } from "./TurnProcess";
import { CollapsibleMessageText } from "./CollapsibleMessageText";
import { CompactionRow } from "./AssistantTurn";

/** Task briefs share the user's eight-line preview while retaining full text. */
function TaskBrief({ source, fallback, onDetail }: {
  source: UiMessage; fallback: string;
  onDetail: (source: UiMessage, message: UiMessage) => () => void;
}) {
  const sessionId = useContext(ToolDetailSessionContext);
  const detail = useToolMessageDetail(sessionId ?? undefined, source, true);
  useLayoutEffect(() => {
    if (detail.message !== source) return onDetail(source, detail.message);
  }, [source, detail.message, onDetail]);
  const { t } = useTranslation();
  const args = detail.message.toolArgs as { task?: unknown } | undefined;
  const text = typeof args?.task === "string" ? args.task : fallback;
  return <div className="message-row user">
    <div className="message-col"><div className="message-line"><div className="message-bubble">
      <CollapsibleMessageText>{text}</CollapsibleMessageText>
      {detail.error ? <div role="alert">{detail.error}
        <button type="button" onClick={detail.retry}>{t("search.retry")}</button>
      </div> : null}
    </div></div></div>
  </div>;
}

/** Mount folded work on demand, then retain tool disclosure state. */
function ProcessStep({ visible, children }: { visible: boolean; children: () => ReactNode }) {
  const wasShown = useRef(false);
  useLayoutEffect(() => { if (visible) wasShown.current = true; }, [visible]);
  return <div className="turn-process-step" hidden={!visible} inert={!visible}>
    {visible || wasShown.current ? children() : null}
  </div>;
}

export function ReadonlyAssistantTurn({ entry, isActive }: { entry: AssistantTurnEntry; isActive: boolean }) {
  const thinkingDisplayMode = useAppStore(state => resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode));
  const showThinking = useAppStore(state => state.settings?.showThinking === true);
  const { process, responses, trailingMessages, responseStarted, stepCount } =
    projectSubagentTurn(entry, isActive, showThinking);
  const latestActivity = isActive ? process.findLast(part => part.kind === "activity") : undefined;
  const hasCompletedResponse = responses.some(part => Boolean(part.message.content.trim()) &&
    part.message.status !== "streaming" && !isFailedAssistantPart(part));
  const preserveUnfinishedProcess = !isActive && !hasCompletedResponse;
  return <div className="message-row assistant assistant-turn" data-turn-settled={!isActive ? "true" : undefined}>
    <div className="message-col">
      <TurnProcess processParts={process} turnParts={entry.parts} isActive={isActive}
        turnKey={`subagent:${entry.id}`} startedAt={entry.startedAt}
        thinkingDisplayMode={thinkingDisplayMode} responseStarted={responseStarted}
        showThinking={showThinking} stepCountOverride={stepCount}>
        {open => process.map((part, index) => {
          if (part.kind === "compaction") {
            const visible = open || isActive || part.mark.phase === "running";
            return <div key={part.mark.id} className="turn-process-step" hidden={!visible} inert={!visible}>
              <CompactionRow mark={part.mark} />
            </div>;
          }
          const key = part.kind === "message" ? part.message.id : `activity-${part.items[0].message.id}-${index}`;
          return <ProcessStep key={key} visible={open || isActive || preserveUnfinishedProcess || isFailedAssistantPart(part)}>
            {() => part.kind === "activity" ? (
              <ActivityGroup embedded hostLiveWrite={false} items={part.items} endedAt={part.endedAt}
                isActive={part === latestActivity} turnActive={isActive && part === latestActivity}
                responseStarted={responseStarted} />
            ) : <StreamingAssistantMessage message={part.message} isActive={isActive} />}
          </ProcessStep>;
        })}
      </TurnProcess>
      {responses.map(part => <StreamingAssistantMessage key={part.message.id} message={part.message} isActive={isActive} />)}
      {trailingMessages.map(part => <StreamingAssistantMessage key={part.message.id} message={part.message} isActive={false} />)}
    </div>
  </div>;
}

/** Reuse the main Agent turn's process disclosure, clock, steps and answer lane. */
export const SubagentTranscript = memo(function SubagentTranscript({ run, isActive }: {
  run: SubagentRun;
  isActive: boolean;
}) {
  const [loaded, setLoaded] = useState(() => new Map<UiMessage, ContextCompactionMark[]>());
  const onDetail = useCallback((source: UiMessage, message: UiMessage) => {
    const marks = delegateMarks(message);
    if (marks.length) setLoaded(previous => new Map(previous).set(source, marks));
    return () => {
      if (marks.length) setLoaded(previous => {
        const next = new Map(previous);
        next.delete(source);
        return next;
      });
    };
  }, []);
  const entries = useMemo(() => subagentTranscriptEntries(run, loaded), [run, loaded]);
  const lastEntry = entries.findLast(entry => entry.kind !== "compaction");
  return <div className="thread-content subagent-transcript">
    {entries.map((entry) => {
      if (entry.kind === "compaction") return <CompactionRow key={entry.mark.id} mark={entry.mark} />;
      if (entry.kind === "assistant-error") {
        return <AssistantErrorMessage key={entry.message.id} message={entry.message} />;
      }
      if (entry.kind === "message" && entry.message.role === "user") {
        const task = run.tasks?.find(task => `delegate-task-${task.id}` === entry.message.id);
        return <TaskBrief onDetail={onDetail} key={entry.message.id} source={task ?? entry.message} fallback={entry.message.content} />;
      }
      if (entry.kind === "message") {
        return <StreamingAssistantMessage key={entry.message.id} message={entry.message} isActive={false} />;
      }
      return <ReadonlyAssistantTurn key={entry.id} entry={entry} isActive={isActive && entry === lastEntry} />;
    })}
  </div>;
});
