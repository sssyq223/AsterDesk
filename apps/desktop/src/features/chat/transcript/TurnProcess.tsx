import { Fragment, memo, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { TurnProcessDetailsContext, TurnProcessTimingContext, TurnProcessDisclosureContext, turnProcessDisclosureChoice } from "../../../lib/turn-process-context";
import {
  processContainsMessage,
  turnElapsedSeconds,
  turnProcessStatus,
  visibleProcessSteps,
  type TurnTiming,
} from "../../../lib/turn-process";
import { IconChevronRight } from "../../../components/icons";

function derivedTurnEndedAt(
  parts: readonly AssistantTurnPart[],
  startedAt?: number,
): number | undefined {
  const candidates: number[] = [];
  for (const part of parts) {
    if (part.kind === "activity") {
      const activityEnd = Date.parse(part.endedAt ?? "");
      if (Number.isFinite(activityEnd)) candidates.push(activityEnd);
      for (const item of part.items) {
        const message = item.message;
        const toolEnd = Date.parse(message.toolCompletedAt ?? "");
        if (Number.isFinite(toolEnd)) candidates.push(toolEnd);
        const createdAt = Date.parse(message.createdAt);
        if (Number.isFinite(createdAt) && typeof message.toolDurationMs === "number") {
          candidates.push(createdAt + Math.max(0, message.toolDurationMs));
        }
      }
      continue;
    }
    const createdAt = Date.parse(part.message.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    const responseDuration =
      typeof part.message.responseDurationMs === "number"
        ? Math.max(0, part.message.responseDurationMs)
        : 0;
    candidates.push(createdAt + responseDuration);
  }
  const endedAt = candidates.length > 0 ? Math.max(...candidates) : undefined;
  return endedAt !== undefined && (startedAt === undefined || endedAt >= startedAt)
    ? endedAt
    : undefined;
}
import { useAutomaticDisclosure } from "./shared";

/** Only this small label ticks. Markdown, tools and the transcript do not. */
export const TurnProcessLabel = memo(function TurnProcessLabel({
  timing, status, count = 0,
}: {
  timing: TurnTiming;
  status: ReturnType<typeof turnProcessStatus>;
  count?: number;
}) {
  const { t } = useTranslation();
  const active = status === "running";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || timing.startedAt === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, timing.startedAt]);
  const seconds = turnElapsedSeconds(timing, active, now);
  const elapsed = seconds === undefined ? undefined : t("chat.turnElapsed", {
    time: t(seconds < 60 ? "chat.turnDurationSeconds" : "chat.turnDurationMinutes", {
      minutes: Math.floor(seconds / 60), seconds: seconds % 60,
    }),
  });
  const steps = count > 0 ? t("chat.processingSteps", { count }) : undefined;
  const segments = [elapsed, steps].filter((value): value is string => Boolean(value));
  return <span className={`tool-activity-label${active ? " running" : ""}`}>
    {segments.length
      ? segments.map((segment, index) => (
          <Fragment key={`${segment}-${index}`}>
            {index > 0 ? <span className="transcript-meta-separator" aria-hidden>·</span> : null}
            {segment}
          </Fragment>
        ))
      : null}
  </span>;
});


export function TurnProcess({
  processParts, turnParts, isActive, requestId, turnKey, startedAt, children,
}: {
  processParts: readonly AssistantTurnPart[];
  turnParts: readonly AssistantTurnPart[];
  isActive: boolean;
  requestId?: string;
  turnKey: string;
  startedAt?: number;
  children: (open: boolean) => ReactNode;
}) {
  const search = useContext(TranscriptSearchContext);
  const timings = useContext(TurnProcessTimingContext);
  const runtime = requestId ? timings.get(requestId) : undefined;
  const choices = useContext(TurnProcessDisclosureContext);
  const memory = turnProcessDisclosureChoice(choices, turnKey);
  const revealRequest = search && processContainsMessage(processParts, search.messageId)
    ? search.requestId : undefined;
  const disclosure = useAutomaticDisclosure(
    isActive, revealRequest,
    memory,
    1400,
    true,
  );
  const detailsId = useId();
  const count = visibleProcessSteps(processParts.filter((part) =>
    part.kind !== "message" || part.message.role !== "user",
  ), "detailed", isActive);
  const status = turnProcessStatus(turnParts, isActive, runtime);
  const derivedEndedAt = derivedTurnEndedAt(turnParts, startedAt);
  return (
    <section className={`turn-process${disclosure.open ? " open" : ""}${isActive ? " active" : ""}`}>
      <button type="button" ref={disclosure.titleRef} className="tool-activity-header"
        aria-expanded={disclosure.open} aria-controls={detailsId}
        onClick={() => disclosure.toggle()}>
        <TurnProcessLabel
          timing={runtime
            ? { ...runtime, endedAt: runtime.endedAt ?? derivedEndedAt }
            : { startedAt, endedAt: derivedEndedAt }}
          status={status}
          count={count}
        />
        <span className="tool-activity-caret" aria-hidden><IconChevronRight size={12} /></span>
      </button>
      {/* Individual process chunks collapse, never interleaved user steering. */}
      <div id={detailsId} className="turn-process-body">
        <TurnProcessDetailsContext.Provider value={true}>
          {children(disclosure.open)}
        </TurnProcessDetailsContext.Provider>
      </div>
    </section>
  );
}
