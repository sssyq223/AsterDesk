import type { AppSettings, UiMessage } from "@asterdesk/shared";
import type { AssistantTurnEntry, AssistantTurnPart } from "./assistant-turns";

type ThinkingDisplayMode = NonNullable<AppSettings["thinkingDisplayMode"]>;

export function resolveThinkingDisplayMode(value: unknown): ThinkingDisplayMode {
  return value === "detailed" ? "detailed" : "compact";
}

export function isThinkingActive(message: UiMessage, active: boolean): boolean {
  return active && message.status === "streaming" && !message.content.trim();
}

/** Provider thinking is a live phase, not a durable process step. */
export function isTransientThinkingVisible(
  message: UiMessage,
  active: boolean,
  responseStarted = false,
): boolean {
  return !responseStarted && isThinkingActive(message, active);
}

export function isTurnThinking(
  parts: readonly AssistantTurnPart[],
  active: boolean,
): boolean {
  const latestPart = parts.findLast((part) => part.kind === "activity");
  const latestActivity =
    latestPart?.kind === "activity" ? latestPart.items.at(-1) : undefined;
  return (
    latestActivity?.kind === "thinking" &&
    isThinkingActive(latestActivity.message, active)
  );
}

export function processContainsMessage(
  parts: readonly AssistantTurnPart[],
  messageId: string,
): boolean {
  return parts.some((part) => {
    if (part.kind === "message") return part.message.id === messageId;
    if (part.kind === "compaction") return false;
    return part.items.some((item) => {
      if (item.message.id === messageId) return true;
      return (
        item.kind === "tool" &&
        Boolean(item.delegate?.items.some((row) => row.message.id === messageId))
      );
    });
  });
}

export function hasFailedProcessTool(parts: readonly AssistantTurnPart[]): boolean {
  return parts.some(
    (part) =>
      part.kind === "activity" &&
      part.items.some(
        (item) =>
          item.kind === "tool" &&
          (item.message.toolStatus === "error" ||
            item.message.toolStatus === "denied" ||
            item.message.isError),
      ),
  );
}

function toolResultCode(message: UiMessage): string | undefined {
  const result = message.toolResult;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return undefined;
  }
  const directCode = (result as { code?: unknown }).code;
  if (typeof directCode === "string") return directCode;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  const detailsCode = (details as { code?: unknown }).code;
  return typeof detailsCode === "string" ? detailsCode : undefined;
}

/** A user stop can be persisted as an errored tool result rather than an
 * aborted message. Keep that distinct from an ordinary tool failure so the
 * transcript preserves the process that was visible immediately before Stop. */
export function hasInterruptedTurnProcess(
  parts: readonly AssistantTurnPart[],
): boolean {
  return parts.some((part) => {
    if (part.kind === "compaction") return false;
    const messages = part.kind === "activity"
      ? part.items.map((item) => item.message)
      : [part.message];
    return messages.some(
      (message) =>
        message.status === "aborted" ||
        message.error?.code === "TURN_ABORTED" ||
        toolResultCode(message) === "TOOL_ABORTED",
    );
  });
}

/** Both display modes share the whole-turn disclosure. */
export function shouldGroupTurnProcess(_mode: ThinkingDisplayMode): boolean {
  return true;
}

/** Live work is visible; settled work collapses unless the reader took control. */
export function shouldAutoOpenTurnProcess(
  _mode: ThinkingDisplayMode,
  isActive: boolean,
  _hasToolFailure: boolean,
): boolean {
  return isActive;
}

/** Failed partials remain readable even when subsequent work collapses. */
export function isFailedAssistantPart(part: AssistantTurnPart): boolean {
  return part.kind === "message" && part.message.role === "assistant" &&
    Boolean(part.message.error || part.message.status === "aborted" ||
      part.message.status === "error");
}

/**
 * Only a trailing assistant text can be the answer: text followed by tools is
 * progress. The stream carries no final-answer marker, so a live trailing text
 * remains visible until a later activity establishes that it was intermediate.
 * Interrupted/error text followed by resumed work stays at its original
 * process position and remains visible when the disclosure is collapsed.
 */
export function projectTurnProcess(entry: AssistantTurnEntry) {
  const last = entry.parts.filter((part) =>
    part.kind !== "compaction" &&
      (part.kind !== "message" || part.message.role !== "user"),
  ).at(-1);
  const answer =
    last?.kind === "message" && (last.message.content.trim() || isFailedAssistantPart(last))
      ? last
      : undefined;
  const process: AssistantTurnPart[] = [];
  const responses: Extract<AssistantTurnPart, { kind: "message" }>[] = [];
  const trailingMessages: Extract<AssistantTurnPart, { kind: "message" }>[] = [];
  const answerIndex = answer ? entry.parts.indexOf(answer) : -1;
  for (const part of entry.parts) {
    if (part.kind === "message" && part === answer) {
      responses.push(part);
    } else if (answerIndex >= 0 && entry.parts.indexOf(part) > answerIndex &&
        part.kind === "message" && part.message.role === "user") {
      // Steering received after the current answer must stay below that answer,
      // even while more deltas update the same assistant message above it.
      trailingMessages.push(part);
    } else {
      process.push(part);
    }
  }
  return { process, responses, trailingMessages };
}

/**
 * Presentation-only projection. Never mutate messages or provider reasoning.
 *
 * Reasoning always belongs to the activity group it explains; it is never a block
 * of its own beside the prose. The toggle changes how the group paints those
 * items, not whether they survive projection: on, each thought gets its own
 * expandable row; off, the thought is a transient live ticker that the group
 * shows only while the model is still thinking, and drops once the turn settles.
 * Keeping the items here is what lets that live ticker read them; whether a
 * settled thought is drawn is the group's decision. Blank reasoning carries
 * nothing in either mode.
 */
export function projectThinkingVisibility(
  parts: readonly AssistantTurnPart[],
  _showThinking: boolean,
): AssistantTurnPart[] {
  return parts.flatMap((part): AssistantTurnPart[] => {
    if (part.kind !== "activity") return [part];
    const items = part.items.filter(
      (item) => item.kind !== "thinking" || Boolean(item.message.thinking?.trim()),
    );
    if (!items.length) return [];
    return [items.length === part.items.length ? part : { ...part, items }];
  });
}

export function processPartHasVisibleContent(part: AssistantTurnPart): boolean {
  if (part.kind === "compaction") return true;
  if (part.kind === "activity") {
    return part.items.some(
      (item) =>
        item.kind !== "thinking" || Boolean(item.message.thinking?.trim()),
    );
  }
  if (part.message.role === "user") return true;
  return Boolean(
    part.message.content.trim() ||
      part.message.thinking?.trim() ||
      part.message.error,
  );
}

export function visibleProcessSteps(
  parts: readonly AssistantTurnPart[],
  _mode: ThinkingDisplayMode,
  active: boolean,
  responseStarted = false,
  showThinking = false,
): number {
  let count = 0;
  for (const part of parts) {
    if (part.kind === "compaction") continue;
    if (part.kind === "message") {
      if (part.message.content.trim()) count += 1;
      continue;
    }
    let previousThinking = false;
    for (const item of part.items) {
      if (item.kind === "thinking" && !item.message.thinking?.trim()) continue;
      if (item.kind === "thinking") {
        // On: one row per thought run, however many adjacent frames the provider
        // streamed into it. Off: no row, so only the live status line counts — a
        // settled thought is not shown and must not pad the total.
        if (showThinking
          ? !previousThinking
          : isTransientThinkingVisible(item.message, active, responseStarted)) {
          count += 1;
        }
      } else {
        count += 1;
      }
      previousThinking = item.kind === "thinking";
    }
  }
  return count;
}

/**
 * Keep the aggregate step total stable when a streamed answer takes over from
 * provider thinking. Thinking is transient for the disclosure body, but once
 * an answer exists it has already occupied a visible process step; dropping it
 * from the clock at that exact transition makes the live header lose its
 * suffix. A turn with thinking only still settles to zero as before.
 */
export function turnProcessStepCount(
  parts: readonly AssistantTurnPart[],
  mode: ThinkingDisplayMode,
  active: boolean,
  responseStarted = false,
  showThinking = false,
): number {
  const visible = visibleProcessSteps(parts, mode, active, responseStarted, showThinking);
  if (!responseStarted) return visible;
  // The fallback is a historical count. Use an active projection so a thought
  // that ended as the answer began remains counted after the turn settles.
  return Math.max(visible, visibleProcessSteps(parts, mode, true, false, showThinking));
}

export type TurnTiming = { startedAt?: number; endedAt?: number };
export type RuntimeTurnTiming = TurnTiming & {
  turnId: string;
  status?: "completed" | "failed";
};

/** Only real request/terminal timestamps count, never mount time or model throughput. */
export function turnProcessTiming(
  _parts: readonly AssistantTurnPart[],
  timing: TurnTiming = {},
): TurnTiming {
  const startedAt = Number.isFinite(timing.startedAt) ? timing.startedAt : undefined;
  const endedAt = startedAt !== undefined && Number.isFinite(timing.endedAt) &&
    timing.endedAt! >= startedAt ? timing.endedAt : undefined;
  return { startedAt, endedAt };
}

/** Invalid runtime cache entries must not mask usable historical timestamps. */
export function resolveTurnProcessTiming(
  runtime: TurnTiming | undefined,
  historical: TurnTiming,
  active: boolean,
): TurnTiming {
  const fallback = turnProcessTiming([], historical);
  const startedAt = Number.isFinite(runtime?.startedAt)
    ? runtime!.startedAt : fallback.startedAt;
  const runtimeEnd = turnProcessTiming([], { startedAt, endedAt: runtime?.endedAt }).endedAt;
  const endedAt = runtimeEnd ?? turnProcessTiming([], {
    startedAt, endedAt: fallback.endedAt,
  }).endedAt;
  // A stale start can also be later than every persisted terminal timestamp.
  // Use the coherent historical pair once settled, not a fabricated finish.
  if (!active && endedAt === undefined && fallback.endedAt !== undefined) return fallback;
  return { startedAt, endedAt };
}

export function turnElapsedSeconds(timing: TurnTiming, active: boolean, now: number): number | undefined {
  const { startedAt, endedAt } = turnProcessTiming([], timing);
  const end = active ? now : endedAt;
  if (startedAt === undefined || end === undefined || !Number.isFinite(end) || end < startedAt) return undefined;
  return Math.ceil((end - startedAt) / 1000);
}

export function turnProcessStatus(parts: readonly AssistantTurnPart[], active: boolean, runtime?: RuntimeTurnTiming) {
  if (active) return "running";
  const messages = parts.flatMap((part) =>
    part.kind === "message"
      ? [part.message]
      : part.kind === "activity"
        ? part.items.map((item) => item.message)
        : [],
  );
  const lastNonUserPart = [...parts].reverse().find(
    (part) => part.kind !== "compaction" &&
      (part.kind !== "message" || part.message.role !== "user"),
  );
  const finalMessage =
    lastNonUserPart?.kind === "message" && lastNonUserPart.message.role === "assistant"
      ? lastNonUserPart.message
      : undefined;
  const hasCompletedAnswer = Boolean(
    finalMessage?.content.trim() &&
      finalMessage.status !== "streaming" &&
      finalMessage.status !== "aborted" &&
      finalMessage.status !== "error" &&
      !finalMessage.error,
  );
  // A tool can fail transiently before the model retries or explains the
  // result successfully. The final assistant answer is the turn's outcome;
  // do not label that completed turn as failed because of an earlier row.
  if (hasCompletedAnswer) return "settled";
  const hasCompletedActivity = parts.some(
    (part) =>
      part.kind === "activity" &&
      part.items.some(
        (item) =>
          item.kind !== "thinking" &&
          item.message.status !== "streaming" &&
          item.message.toolStatus !== "running",
      ),
  );
  if (hasInterruptedTurnProcess(parts)) return "aborted";
  if (hasFailedProcessTool(parts)) return "failed";
  // A provider/context error can terminate the next model request after all
  // tools have settled. The error card describes that request; it must not
  // rewrite the already-completed process row as a failed tool run.
  if (runtime?.status === "failed" || messages.some((message) => message.status === "error" || message.error)) {
    return hasCompletedActivity ? "settled" : "failed";
  }
  // Without a terminal event, a stopped stream is not evidence of success.
  if (messages.some((message) => message.status === "streaming" || message.toolStatus === "running")) return "stopped";
  if (runtime?.status === "completed") return "settled";
  return "settled";
}

export function firstTurnRequest(messages: readonly UiMessage[]): UiMessage | undefined {
  return messages.findLast((message) => message.role === "user" && !message.steering && !message.parentToolCallId);
}

/** A phase is turn-owned too: a fresh pending clock must not carry an old retry. */
export function requestOwnsRuntimeTurn(timing: RuntimeTurnTiming | undefined, activeTurnId?: string): boolean {
  return Boolean(timing && !timing.turnId.startsWith("pending:") &&
    timing.endedAt === undefined && timing.status === undefined &&
    (!activeTurnId || timing.turnId === activeTurnId));
}

// Observations belong to a projection snapshot, not to a historical request.
// Weak keys give them the same lifetime as the pane's timing map; no durable
// message fields or synthetic request keys are introduced.
const provisionalRuntimeTurns = new WeakMap<ReadonlyMap<string, RuntimeTurnTiming>, {
  previousRequestId: string;
  timing: RuntimeTurnTiming;
  awaitingOutput?: boolean;
}>();
/** Pane-local projection of existing runtime identity and terminal metadata.
 * A result is attached only to a runtime ID observed for that request. No guessed
 * finish on unmount/stop, and no association of an old result with a new request.
 */
export function projectRuntimeTurnTimings(
  previous: ReadonlyMap<string, RuntimeTurnTiming>,
  request: UiMessage | undefined,
  activeTurnId: string | undefined,
  result: { turnId: string; finishedAt: number; status: "completed" | "failed" } | undefined,
  activeStartedAt?: number,
  messages: readonly UiMessage[] = [],
  previousRequestId?: string,
): ReadonlyMap<string, RuntimeTurnTiming> {
  let next = previous;
  const validActiveStartedAt = Number.isFinite(activeStartedAt) ? activeStartedAt : undefined;
  let provisional = provisionalRuntimeTurns.get(previous);
  if (activeTurnId && provisional && provisional.timing.turnId !== activeTurnId) {
    provisional = undefined;
    next = new Map(next);
  }
  if (request) {
    const requestStartedAt = turnProcessTiming([], {
      startedAt: Date.parse(request.createdAt),
    }).startedAt;
    const requestTiming = previous.get(request.id);
    const requestIndex = messages.findIndex((message) => message.id === request.id);
    const sameRequestOutput = requestIndex >= 0 && validActiveStartedAt !== undefined &&
      messages.some((message, index) => index > requestIndex && message.role === "assistant" &&
        Date.parse(message.createdAt) >= validActiveStartedAt);
    // A cold status without an observed request binding is ambiguous: it can
    // describe either preparation of this request or a status-first next turn.
    // Cold observations require output; only a known terminal boundary permits
    // a request transition alone. Never settle history from a status alone.
    const unboundColdRequest = previous.size === 0 && requestIndex >= 0;
    const deferredRequest = provisional?.previousRequestId === request.id;
    const terminalRequest = requestTiming && requestTiming.turnId !== activeTurnId &&
      requestTiming.endedAt !== undefined && validActiveStartedAt !== undefined &&
      validActiveStartedAt > requestTiming.endedAt;
    const deferBinding = Boolean(activeTurnId && requestIndex >= 0 && !sameRequestOutput &&
      (unboundColdRequest || provisional?.awaitingOutput || deferredRequest || terminalRequest));
    if (deferBinding && !provisional) {
      provisional = { previousRequestId: request.id,
        awaitingOutput: unboundColdRequest,
        timing: { turnId: activeTurnId!, startedAt: validActiveStartedAt } };
      next = new Map(next);
    }
    const observedTiming = provisional && !deferBinding &&
      (provisional.previousRequestId !== request.id || sameRequestOutput)
      ? provisional.timing : undefined;
    const activeEntry = activeTurnId
      ? [...previous.entries()].findLast(([, timing]) => timing.turnId === activeTurnId)
      : undefined;
    const activeOwner = activeEntry && messages.find((message) => message.id === activeEntry[0]);
    // Status can arrive while the transcript still ends in the previous request.
    // Only that terminal-boundary evidence permits transferring a provisional
    // binding. A queued/ordinary append is not steering of the preceding turn.
    const statusBeforeRequest = Boolean(activeEntry && result &&
      result.turnId !== activeTurnId && activeEntry[1].startedAt !== undefined &&
      activeEntry[1].startedAt > result.finishedAt && activeOwner &&
      Date.parse(activeOwner.createdAt) <= result.finishedAt);
    const replacedOwner = Boolean(activeEntry && !activeOwner &&
      !("queuedTurnStarting" in request && request.queuedTurnStarting === true) &&
      ((messages.length > 0 && previousRequestId === activeEntry[0]) ||
        (requestStartedAt !== undefined && activeEntry[1].startedAt === requestStartedAt)));
    const differentOwner = activeEntry && activeEntry[0] !== request.id &&
      requestTiming?.turnId !== activeTurnId && !request.steering &&
      !replacedOwner && !statusBeforeRequest;
    // On a cold mount there is no pane-local binding. Require a distinct older
    // request as well as the timestamp boundary; never reset a known same-ID
    // clock just because its durable timestamp or reconnect status moved.
    const coldOlderRequest = !observedTiming && !activeEntry && requestTiming?.turnId !== activeTurnId &&
      validActiveStartedAt !== undefined && requestStartedAt !== undefined &&
      requestStartedAt > validActiveStartedAt &&
      messages.some((message) => message.id !== request.id && message.role === "user" &&
        !message.steering && !message.parentToolCallId &&
        (!result || result.turnId === activeTurnId || Date.parse(message.createdAt) > result.finishedAt) &&
        Date.parse(message.createdAt) <= validActiveStartedAt);
    const requestTurnId = deferBinding || differentOwner || coldOlderRequest ||
      (activeTurnId && result?.turnId === activeTurnId &&
        requestStartedAt !== undefined && result.finishedAt <= requestStartedAt)
      ? undefined : activeTurnId;
    const activeTiming = requestTurnId && activeEntry?.[1].endedAt === undefined
      ? activeEntry?.[1] : undefined;
    const pendingTiming = [...previous.entries()].findLast(
      // Hydration replaces a row; two retained requests with identical send
      // timestamps are still separate requests.
      ([id, timing]) => timing.turnId.startsWith("pending:") && timing.endedAt === undefined &&
        (id === request.id || !messages.some((message) => message.id === id)) &&
        ((requestStartedAt !== undefined && timing.startedAt === requestStartedAt) ||
          (messages.length > 0 && id === previousRequestId &&
            !("queuedTurnStarting" in request && request.queuedTurnStarting === true))),
    )?.[1];
    // A live pending clock already includes send/preparation time. Runtime
    // adoption and reconnect status must never move that same clock forward.
    // A completed attempt or a different real turn still starts a fresh clock.
    const continuousStartedAt = (source: RuntimeTurnTiming): number | undefined => {
      const previousStart = turnProcessTiming([], source).startedAt;
      const pendingBelongsToRequest = source.turnId.startsWith("pending:") &&
        previousStart !== undefined && (source === requestTiming || source === pendingTiming) &&
        (!result || result.turnId === requestTurnId || previousStart > result.finishedAt ||
          (source === requestTiming && messages.some((message) => message.id !== request.id &&
            previous.get(message.id)?.turnId === result.turnId)));
      const continuous = source.endedAt === undefined && source.status === undefined &&
        (source.turnId === requestTurnId || pendingBelongsToRequest);
      if (!continuous) return validActiveStartedAt ?? requestStartedAt;
      return previousStart !== undefined && validActiveStartedAt !== undefined
        ? Math.min(previousStart, validActiveStartedAt)
        : previousStart ?? validActiveStartedAt ?? requestStartedAt;
    };
    if (requestTurnId && requestTiming?.turnId !== requestTurnId) {
      const ownPending = requestTiming?.turnId.startsWith("pending:")
        ? requestTiming : pendingTiming;
      const pendingStart = ownPending?.endedAt === undefined
        ? turnProcessTiming([], ownPending).startedAt : undefined;
      // The observation owns runtime identity, not send/preparation time. Only
      // this request (or an actual replacement) may contribute a pending start.
      const observedSource = observedTiming && pendingStart !== undefined
        ? { ...observedTiming, startedAt: observedTiming.startedAt === undefined
            ? pendingStart : Math.min(pendingStart, observedTiming.startedAt) }
        : observedTiming;
      const source = observedSource ?? activeTiming ?? requestTiming ?? pendingTiming;
      if (observedTiming) provisional = undefined;
      next = new Map(next).set(request.id, source
        ? source.turnId === requestTurnId
          ? continuousStartedAt(source) === source.startedAt ? source : { ...source, startedAt: continuousStartedAt(source) }
          : {
              // A new runtime identity must not inherit the previous runtime's
              // finish/status, even when both belong to the same user request.
              turnId: requestTurnId,
              startedAt: continuousStartedAt(source),
            }
        : {
            turnId: requestTurnId,
            startedAt: validActiveStartedAt ?? requestStartedAt,
          });
    } else if (!requestTurnId && !requestTiming) {
      next = new Map(next).set(request.id, {
        turnId: `pending:${request.id}`,
        // Without an adopted runtime identity its timestamp may still belong
        // to the previous turn. The new request owns the pending clock.
        startedAt: pendingTiming?.startedAt ?? requestStartedAt,
      });
    }
  }
  if (result) {
    if (provisional?.timing.turnId === result.turnId) {
      provisional = { ...provisional, timing: { ...provisional.timing,
        endedAt: result.finishedAt, status: result.status } };
      if (next === previous) next = new Map(next);
    }
    for (const [id, timing] of next) {
      if (timing.turnId !== result.turnId || (timing.endedAt === result.finishedAt && timing.status === result.status)) continue;
      const endedAt = turnProcessTiming([], { ...timing, endedAt: result.finishedAt }).endedAt;
      next = new Map(next).set(id, { ...timing, endedAt, status: result.status });
    }
  }
  if (provisional) provisionalRuntimeTurns.set(next, provisional);
  return next;
}
