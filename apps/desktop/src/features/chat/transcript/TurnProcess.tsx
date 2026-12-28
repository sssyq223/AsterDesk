import { formatElapsedDuration } from "../../../lib/elapsed-duration";
import { TurnProcessView } from "@asterdesk/chat-ui/transcript";
import { SharedChatView } from "../../../lib/shared-chat-view";
import { Fragment, memo, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { TurnProcessDetailsContext, TurnProcessTimingContext, TurnProcessDisclosureContext, turnProcessDisclosureChoice } from "../../../lib/turn-process-context";
import {
  processContainsMessage,
  turnElapsedSeconds,
  resolveTurnProcessTiming,
  turnProcessStatus,
  turnProcessStepCount,
  type TurnTiming,
} from "../../../lib/turn-process";
import { IconChevronRight } from "../../../components/icons";
import { useProcessDisclosureMotion } from "../../../lib/use-process-disclosure-motion";
import {
  LiveWriteStatus,
  usePendingWrite,
  useWritePreview,
  writeProgressPath,
} from "./WriteProgress";

function derivedTurnEndedAt(
  parts: readonly AssistantTurnPart[],
  startedAt?: number,
): number | undefined {
  const candidates: number[] = [];
  for (const part of parts) {
    if (part.kind === "compaction") continue;
    if (part.kind === "activity") {
      const activityEnd = Date.parse(part.endedAt ?? "");
      if (Number.isFinite(activityEnd)) candidates.push(activityEnd);
      for (const item of part.items) {
        const message = item.message;
        const toolEnd = Date.parse(message.toolCompletedAt ?? "");
        if (Number.isFinite(toolEnd)) candidates.push(toolEnd);
        const createdAt = Date.parse(message.createdAt);
        if (Number.isFinite(createdAt)) {
          // Older persisted tool rows do not always carry `toolCompletedAt` or
          // `toolDurationMs`. Their creation time is still a real terminal
          // lower bound, so keep it in the history clock instead of dropping
          // the entire elapsed label.
          candidates.push(createdAt);
          if (typeof message.toolDurationMs === "number") {
            candidates.push(createdAt + Math.max(0, message.toolDurationMs));
          }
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

function derivedTurnStartedAt(
  parts: readonly AssistantTurnPart[],
  startedAt?: number,
): number | undefined {
  if (startedAt !== undefined && Number.isFinite(startedAt)) return startedAt;
  const candidates: number[] = [];
  for (const part of parts) {
    if (part.kind === "compaction") continue;
    const messages = part.kind === "activity"
      ? part.items.map((item) => item.message)
      : [part.message];
    for (const message of messages) {
      const createdAt = Date.parse(message.createdAt);
      if (Number.isFinite(createdAt)) candidates.push(createdAt);
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : undefined;
}
import { useAutomaticDisclosure } from "./shared";
import { taskProgressSnapshots } from "../task-progress/model";
import type { TaskProgressSnapshot } from "@asterdesk/shared";

/** Only this small label ticks. Markdown, tools and the transcript do not. */
export const TurnProcessLabel = memo(function TurnProcessLabel({
  timing, status, count = 0, taskProgress = [], liveWriteSessionId,
}: {
  timing: TurnTiming;
  status: ReturnType<typeof turnProcessStatus>;
  count?: number;
  taskProgress?: readonly TaskProgressSnapshot[];
  liveWriteSessionId?: string | null;
}) {
  const { t } = useTranslation();
  const pendingWrite = usePendingWrite(liveWriteSessionId);
  const writePreview = useWritePreview(liveWriteSessionId, pendingWrite?.toolCallId);
  const writePath = writePreview?.path ??
    (pendingWrite ? writeProgressPath(pendingWrite.toolArgs) : undefined);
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
    time: formatElapsedDuration(seconds, t),
  });
  const steps = count > 0 ? t("chat.processingSteps", { count }) : undefined;
  const latestProgress = taskProgress.reduce<TaskProgressSnapshot | undefined>((latest, snapshot) =>
    !latest || snapshot.updatedAt >= latest.updatedAt ? snapshot : latest, undefined);
  const progressCount = latestProgress ? t("chat.taskProgress.completedCount", {
    completed: latestProgress.steps.filter(step => step.status === "completed").length,
    total: latestProgress.steps.length,
  }) : undefined;
  const detail = [steps, progressCount].filter(Boolean).join(" · ") || undefined;
  const terminalStatus = status === "failed"
    ? t("chat.turnFailed")
    : status === "stopped"
      ? t("chat.turnStopped")
      : undefined;
  // The outer turn owns the aggregate clock and step total in every state;
  // per-tool groups do not repeat counts when a turn stops or settles.
  // A user interruption is still a measured turn. Keep its normal elapsed
  // time and step count instead of presenting it as an execution failure.
  // A failed turn still has a useful elapsed duration. Once the terminal
  // error card is rendered, the header above it should keep that duration
  // rather than replacing it with a second generic failure label. A turn
  // without terminal timing keeps the explicit status for older/history rows.
  const segments = status === "failed" && elapsed
    ? [elapsed, detail].filter((value): value is string => Boolean(value))
    : terminalStatus
      ? [terminalStatus, progressCount].filter((value): value is string => Boolean(value))
      : [elapsed, detail].filter((value): value is string => Boolean(value));
  if (liveWriteSessionId && pendingWrite && writePreview) {
    return <LiveWriteStatus
      lines={writePreview.lines}
      path={writePath}
      toolName={pendingWrite.toolName}
      labelClassName="tool-activity-label turn-process-label"
    />;
  }
  return <span className="tool-activity-label turn-process-label">
    <SharedChatView kind="summary" elapsed={segments[0]} steps={segments[1]} />
  </span>;
});


export function TurnProcess({
  processParts, turnParts, isActive, requestId, turnKey, startedAt,
  thinkingDisplayMode, responseStarted, showThinking = false, stepCountOverride = 0,
  showHeader = true, hasTaskProgressHistory = false, runtimePhase, processPhase,
  liveWriteSessionId, children,
}: {
  processParts: readonly AssistantTurnPart[];
  turnParts: readonly AssistantTurnPart[];
  isActive: boolean;
  requestId?: string;
  turnKey: string;
  startedAt?: number;
  thinkingDisplayMode: "detailed" | "compact";
  responseStarted: boolean;
  showThinking?: boolean;
  /** Highest live count observed for this turn; streamed thinking can be
   * replaced by answer text in the provider snapshot. */
  stepCountOverride?: number;
  /** Keep the timing header visible even when there are no process steps yet. */
  showHeader?: boolean;
  /** Terminal task history also makes the process disclosure useful. */
  hasTaskProgressHistory?: boolean;
  /** Runtime/reconnect status stays in the same turn container as the clock. */
  runtimePhase?: ReactNode;
  /** Transient runtime status belongs to the collapsible process details. */
  processPhase?: ReactNode;
  /** Session that owns the summary-row write ticker when no activity group shows it. */
  liveWriteSessionId?: string | null;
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
    false, revealRequest,
    memory,
    1400,
    true,
  );
  // `automaticOpen` is false above, so a live turn stays collapsed by default.
  // Preserve an explicit reader/search disclosure while the turn continues;
  // forcing it closed on every reconnect hid already-visible tool details and
  // made the browser clamp the transcript downward.
  const detailsId = useId();
  const projectedCount = turnProcessStepCount(processParts.filter((part) =>
    part.kind !== "message" || part.message.role !== "user",
  ), thinkingDisplayMode, isActive, responseStarted, showThinking);
  const count = Math.max(projectedCount, stepCountOverride);
  const taskProgress = taskProgressSnapshots(turnParts);
  const hasSteps = count > 0;
  const hasPersistentRows = processParts.some((part) => part.kind === "compaction");
  const hasBody = hasSteps || hasPersistentRows || hasTaskProgressHistory || Boolean(processPhase);
  const processOpen = hasBody && disclosure.open;
  const motion = useProcessDisclosureMotion(processOpen);
  const status = turnProcessStatus(turnParts, isActive, runtime);
  const effectiveStartedAt = derivedTurnStartedAt(turnParts, startedAt);
  const derivedEndedAt = derivedTurnEndedAt(turnParts, effectiveStartedAt);
  const timing = resolveTurnProcessTiming(runtime, {
    startedAt: effectiveStartedAt,
    endedAt: derivedEndedAt,
  }, isActive);
  // Change marker: the elapsed header and reconnect/runtime phase share this
  // fixed turn slot; phase changes must update in place instead of inserting a
  // new block above the streamed answer.
  return <TurnProcessView sectionRef={motion.ref} titleRef={disclosure.titleRef} processOpen={processOpen}
    isActive={isActive} hasPersistentRows={hasPersistentRows} runtimePhase={runtimePhase} showHeader={showHeader}
    hasInlineMessages={processParts.some(part => part.kind === "message" && part.message.role === "user")}
    hasBody={hasBody} detailsId={detailsId}
    onToggle={() => { if (hasBody && !isActive) { motion.prepare(); disclosure.toggle(); } }}
    label={<TurnProcessLabel timing={timing} status={status} count={count} taskProgress={taskProgress} liveWriteSessionId={liveWriteSessionId} />} caret={<IconChevronRight size={12} />}>
    <TurnProcessDetailsContext.Provider value={true}>
      {processPhase && processOpen ? <div className="transcript-runtime-phase turn-process-runtime-phase" aria-live="polite">{processPhase}</div> : null}
      {children(processOpen)}
    </TurnProcessDetailsContext.Provider>
  </TurnProcessView>;
}
