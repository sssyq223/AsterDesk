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
    ? [elapsed, steps].filter((value): value is string => Boolean(value))
    : terminalStatus
      ? [terminalStatus]
      : [elapsed, steps].filter((value): value is string => Boolean(value));
  return <span className="tool-activity-label turn-process-label">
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
  processParts, turnParts, isActive, requestId, turnKey, startedAt,
  thinkingDisplayMode, responseStarted, showThinking = false, stepCountOverride = 0,
  showHeader = true, runtimePhase, processPhase, children,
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
  /** Runtime/reconnect status stays in the same turn container as the clock. */
  runtimePhase?: ReactNode;
  /** Transient runtime status belongs to the collapsible process details. */
  processPhase?: ReactNode;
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
  const hasSteps = count > 0;
  const hasPersistentRows = processParts.some((part) => part.kind === "compaction");
  const hasBody = hasSteps || hasPersistentRows || Boolean(processPhase);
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
  return (
    <section
      ref={motion.ref}
      className={`turn-process${processOpen ? " open" : ""}${isActive ? " active" : ""}${hasPersistentRows ? " has-persistent-rows" : ""}`}
      // This flag describes only the outer, persistent runtime slot. A
      // transient process phase can exist inside the disclosure without
      // reserving a second row beside the clock while the disclosure is shut.
      data-phase-empty={runtimePhase ? undefined : "true"}
    >
      {showHeader ? (
        <button type="button" ref={disclosure.titleRef} className="tool-activity-header"
          aria-expanded={hasBody && !isActive ? processOpen : undefined}
          aria-controls={hasBody && !isActive ? detailsId : undefined}
          // A running turn owns its own disclosure: the summary updates in place
          // while rows stream in, and a click there can only fold a list that is
          // still being written. Hand the control back once the turn settles.
          disabled={!hasBody || isActive}
          onClick={() => {
            if (hasBody && !isActive) {
              motion.prepare();
              disclosure.toggle();
            }
          }}>
          <TurnProcessLabel
            timing={timing}
            status={status}
            count={count}
          />
          {hasBody && !isActive ? (
            <span className="tool-activity-caret" aria-hidden><IconChevronRight size={12} /></span>
          ) : null}
        </button>
      ) : null}
      {/* Individual process chunks collapse, never interleaved user steering. */}
      {hasBody ? (
        <div id={detailsId} className="turn-process-body">
          <TurnProcessDetailsContext.Provider value={true}>
            {processPhase && processOpen ? (
              <div
                className="transcript-runtime-phase turn-process-runtime-phase"
                aria-live="polite"
              >
                {processPhase}
              </div>
            ) : null}
            {children(processOpen)}
          </TurnProcessDetailsContext.Provider>
        </div>
      ) : null}
      {/* The live phase trails the work it describes instead of sitting under
          the elapsed clock: a reconnect is the newest event in the turn, so it
          belongs after the last thinking/tool row the reader can see. It stays
          a direct child so the empty-slot rules in chat-shell.css still own its
          height and its 4px pull. */}
      <div
        className="transcript-runtime-phase turn-process-runtime-phase"
        data-phase-empty={runtimePhase ? undefined : "true"}
        aria-live="polite"
        aria-hidden={!runtimePhase}
      >
        {runtimePhase}
      </div>
    </section>
  );
}
