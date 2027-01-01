import { mergeModelSwitchStatus } from "../../lib/model-switch-status";
import i18n from "i18next";
import { activeTaskExecution, mergeTaskSlot, staleTaskSlot } from "../../lib/task-slot";
import {
  projectMessageEnd,
  reconcilePersistedUserMessage,
  reconcileUserMessageEvent,
} from "../../lib/session-transcript";
import type {
  AgentEventEnvelope,
  AgentStatus,
  PlanningStateEvent,
  UiMessage,
} from "@asterdesk/shared";
import {
  applyMessageUpdate,
  compactionProgressMark,
  mergeAgentEventEnvelopes,
} from "@asterdesk/shared";
import { createFrameBatcher } from "../../lib/frame-batcher";
import {
  enqueueAsk,
  removeAskForToolCall,
} from "../../lib/pending-asks";
import {
  enqueuePermission,
  removePermissionForToolCall,
} from "../../lib/pending-permissions";
import {
  isActivePlanExecution,
  isPendingPlan,
  mergePlanCheckpoint,
} from "../../lib/plan-mode-state";
import { formatToolValue } from "../../lib/tool-display";
import { toolResultPayload } from "../../lib/tool-presentation";
import { notifyAssistantChime } from "../../lib/assistant-chime";
import { isKnownAssistantSessionId } from "../../lib/assistant-presentation";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import {
  recordSettledManualCompaction,
  releaseManualCompaction,
  settledManualCompactionAt,
} from "../runtime/manual-compaction";
import { createWriteProgress } from "../runtime/write-progress";
import { createIdleTurnRecovery, releaseTurnState } from "../runtime/idle-turn-recovery";
import type { StoreAccess } from "./types";

export type EventsSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  sessionModeForPlanningState: (
    state: AppState["planningStates"][string],
    kind: PlanningStateEvent["kind"],
  ) => AppState["sessions"][number]["mode"];
  openPlanArtifact: (
    proposal: NonNullable<AppState["pendingPlans"][string]>,
    openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
    pluginViews: AppState["pluginViews"],
  ) => void;
  notifyInteractivePrompt: (
    sessionId: string,
    kind: "ask" | "permission" | "plan",
    payload?: { question?: string; toolName?: string; requestId?: string },
  ) => void;
  triggerAutoTitleSummarization: (sessionId: string) => Promise<void>;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  /** Re-read durable checkpoints when a live compaction event may have raced. */
  refreshSessionCompactions: (sessionId: string) => Promise<void>;
  assistantErrorMessage: (error: {
    code: string;
    message: string;
    retriable?: boolean;
  }) => UiMessage;
  withCompactionMark: (
    marks: AppState["sessionCompactions"][string] | undefined,
    mark: NonNullable<AppState["sessionCompactions"][string]>[number],
  ) => NonNullable<AppState["sessionCompactions"][string]>;
};

export function createEventsSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  sessionModeForPlanningState,
  openPlanArtifact,
  notifyInteractivePrompt,
  triggerAutoTitleSummarization,
  flushPendingSessionConfiguration,
  refreshSessionCompactions,
  assistantErrorMessage,
  withCompactionMark,
}: EventsSliceDependencies): Pick<
  AppState,
  "handlePlansChanged" | "handleAgentEvent" | "getWriteProgress"
> {
  let flushingStreamUpdates = false;
  // A failed request can still deliver late transport frames after a newer
  // prompt has started. Keep the turn boundary here so stale status/error
  // events cannot repaint the newer turn or append an old error at the bottom.
  const latestEventTurnIds = new Map<string, string>();
  const settledEventTurnIds = new Map<string, string>();
  const latestStatusTimes = new Map<string, number>();
  const writeProgress = createWriteProgress();
  const idleRecovery = createIdleTurnRecovery(get, (sessionId, turnId) => {
    settledEventTurnIds.set(sessionId, turnId);
    writeProgress.clear(sessionId);
    runtime.submittedComposerDrafts.delete(sessionId);
    set(state => releaseTurnState(state, sessionId));
    void flushPendingSessionConfiguration(sessionId);
    void get().refreshQueuedPrompts(sessionId);
  });
  // A checkpoint is one visible transaction. The runtime publishes its new
  // generation status just before `compaction_end`; hold that frame so the
  // percentage and transcript divider commit together instead of painting an
  // intermediate post-checkpoint value first.
  const compactingSessions = new Set<string>();
  const pendingCompactionStatuses = new Map<string, AgentStatus>();
  const streamUpdates = createFrameBatcher<AgentEventEnvelope>((envelopes) => {
    flushingStreamUpdates = true;
    try {
      for (const envelope of envelopes) {
        get().handleAgentEvent(envelope);
      }
    } finally {
      flushingStreamUpdates = false;
    }
  });
  // Same-execution replays must stay idempotent: a redelivered tool event
  // cannot append a second row, revive a completed one, or reset its start.
  const transcriptRowsForSession = (sessionId: string): UiMessage[] => {
    const state = get();
    return state.activeSessionId === sessionId
      ? state.messages
      : runtime.sessionTranscriptCache.get(sessionId) ??
        state.retainedTranscripts[sessionId] ??
        [];
  };
  const findToolCallRow = (
    sessionId: string,
    toolCallId: string,
  ): UiMessage | undefined =>
    transcriptRowsForSession(sessionId).find(
      (message) => message.toolCallId === toolCallId,
    );

  return {
    getWriteProgress: () => writeProgress,
    handlePlansChanged: (event) => {
      if (!event?.sessionId || get().sessionDeletionStates?.[event.sessionId] === "deleted" ||
        staleTaskSlot(get().taskSlots?.[event.sessionId], event.taskSlot)) return;
      runtime.nextPlanSyncGeneration(event.sessionId);
      set((state) => {
        const previousCheckpoint = state.planCheckpoints[event.sessionId];
        const checkpoint = mergePlanCheckpoint(previousCheckpoint, event);
        const activeProposal =
          event.state === "awaiting_approval" && isPendingPlan(checkpoint)
            ? checkpoint
            : undefined;
        const pendingPlans = activeProposal
          ? { ...state.pendingPlans, [event.sessionId]: activeProposal }
          : withoutRecordKey(state.pendingPlans, event.sessionId);
        const nextMode = sessionModeForPlanningState(
          event.state,
          event.kind ?? checkpoint?.kind,
        );
        const executionActive = event.taskSlot === undefined
          ? isActivePlanExecution(checkpoint)
          : event.taskSlot?.phase === "queued" || event.taskSlot?.phase === "running";
        const planExecutionWasActive = activeTaskExecution(state, event.sessionId);
        const planExecutionRunChanged = executionActive || planExecutionWasActive;
        return {
          taskSlots: mergeTaskSlot(state.taskSlots, event.sessionId, event.taskSlot),
          planningStates: {
            ...state.planningStates,
            [event.sessionId]: event.state,
          },
          planCheckpoints: checkpoint
            ? { ...state.planCheckpoints, [event.sessionId]: checkpoint }
            : state.planCheckpoints,
          pendingPlans,
          runningSessions: planExecutionRunChanged
            ? { ...state.runningSessions, [event.sessionId]: executionActive }
            : state.runningSessions,
          isRunning:
            state.activeSessionId === event.sessionId && planExecutionRunChanged
              ? executionActive
              : state.isRunning,
          sessions: state.sessions.map((session) =>
            session.id === event.sessionId
              ? { ...session, mode: nextMode }
              : session,
          ),
        };
      });
      const checkpoint = get().planCheckpoints[event.sessionId];
      if (event.state === "awaiting_approval" && isPendingPlan(checkpoint)) {
        openPlanArtifact(
          checkpoint,
          get().openWorkPanelTabForSession,
          get().pluginViews,
        );
      }
      if (event.state === "awaiting_approval" && !event.proposal) {
        void get().restorePendingPlan(event.sessionId);
      }
      if (event.state === "inactive") {
        void get().refreshSessions();
      }
      if (event.state !== "awaiting_approval") {
        void get().refreshQueuedPrompts(event.sessionId);
      }
    },

    handleAgentEvent: (envelope) => {
      const event = envelope.event;
      const incomingTurnId =
        envelope.turnId ??
        (event.type === "status" ? event.status.currentTurnId : undefined);
      const backgroundCompactionStart =
        event.type === "compaction_start" && event.background === true;
      const manualCompactionStart =
        event.type === "compaction_start" && event.reason === "manual" && !event.background;
      const manualRequest = get().manualCompactions?.[envelope.sessionId];
      const manualCompactionEnd = event.type === "compaction_end" && event.reason === "manual";
      const compactionId = event.type === "compaction_end"
        ? (event.mark?.id ?? event.progress?.id)
        : event.type === "compaction_start" ? event.progress?.id : undefined;
      const ownsManualRequest = manualRequest !== undefined &&
        envelope.ts >= manualRequest.requestedAt &&
        (!manualRequest.compactionId || !compactionId || manualRequest.compactionId === compactionId);
      const previousResult = get().latestTurnResults[envelope.sessionId];
      const settledManualAt = settledManualCompactionAt(runtime, envelope.sessionId);
      const remoteManualStart =
        manualCompactionStart &&
        manualRequest === undefined &&
        !get().runningSessions[envelope.sessionId] &&
        !(previousResult && envelope.ts <= previousResult.finishedAt) &&
        !(settledManualAt !== undefined && envelope.ts <= settledManualAt);
      // A manual operation may reuse the settled conversational turn id. Its
      // timestamp and progress identity must still belong to this admission.
      // Remote clients (e.g. mobile LAN/Relay) can also start manual compaction
      // on an idle session without a prior local desktop admission.
      if (manualCompactionStart && ((!ownsManualRequest && !remoteManualStart) ||
          (previousResult && envelope.ts <= previousResult.finishedAt))) return;
      if (manualCompactionEnd && manualRequest && !ownsManualRequest) return;
      // Desktop Main emits the queued turn's user message before the sidecar's
      // `agent_start`. Treat that canonical user boundary as the start of the
      // new turn, otherwise the stale previous turn id filters the row out and
      // the queued assistant response is rendered as a continuation of it.
      const userMessageStartsTurn =
        event.type === "message_start" && event.message.role === "user" &&
        !envelope.parentToolCallId;
      const startsTurn =
        !envelope.parentToolCallId &&
        (userMessageStartsTurn ||
          event.type === "agent_start" ||
          event.type === "turn_start" ||
          (event.type === "compaction_start" && !backgroundCompactionStart && !manualCompactionStart));
      const terminal = get().latestTurnResults[envelope.sessionId];
      // A confirmed local abort is authoritative even if its terminal event is late.
      const locallyAborted = terminal?.errorCode === "TURN_ABORTED" &&
        (!incomingTurnId || terminal.turnId === incomingTurnId);
      if (startsTurn && (locallyAborted ||
          (incomingTurnId && terminal?.turnId === incomingTurnId))) return;
      if (startsTurn && incomingTurnId) {
        latestEventTurnIds.set(envelope.sessionId, incomingTurnId);
        settledEventTurnIds.delete(envelope.sessionId);
        latestStatusTimes.delete(envelope.sessionId);
      }
      const latestTurnId = latestEventTurnIds.get(envelope.sessionId);
      const settledTurnId = terminal?.turnId ?? settledEventTurnIds.get(envelope.sessionId);
      const currentStatus = get().agentStatuses[envelope.sessionId];
      const advancesContextGeneration =
        event.type === "status" &&
        (event.status.contextGeneration ?? 0) >
          (currentStatus?.contextGeneration ?? 0);
      // Progress has its own monotonic identity, independent of conversational
      // settlement and status timestamps. Merge only that metadata before the
      // stale-turn gate; it must not restore activity or replace the ledger.
      if (event.type === "status" && event.status.compactionProgress) {
        const previous = get().sessionCompactions[envelope.sessionId];
        const marks = withCompactionMark(previous, compactionProgressMark(event.status.compactionProgress));
        if (marks !== previous) set(state => ({ sessionCompactions: {
          ...state.sessionCompactions, [envelope.sessionId]: marks,
        } }));
      }
      // The durable echo and a background checkpoint may legitimately arrive
      // after the terminal event. Only a status that advances the durable
      // context generation crosses that boundary; ordinary late status frames
      // from a settled request remain filtered.
      // Recovery releases busy UI, not a result. Accept the real outcome until
      // the next optimistic admission, even before its turn ID is available.
      const lateOutcome = !terminal && incomingTurnId === settledTurnId &&
        !get().runningSessions[envelope.sessionId] &&
        (event.type === "agent_end" || event.type === "error");
      // A Task snapshot is written with the turn that started the delegate,
      // so it can arrive after that turn settled. Child rows are allowed only
      // while their admitted Task row is still streaming.
      const taskDelegationId = (message: UiMessage) => {
        if (message.role !== "tool" || message.toolName !== "Task") return undefined;
        const payload = toolResultPayload(message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
        const id = (payload as { delegationId?: unknown }).delegationId;
        return typeof id === "string" && id ? id : undefined;
      };
      const lateTaskSnapshot = event.type === "message_end" &&
        taskDelegationId(event.message) !== undefined;
      const liveDelegateEvent = envelope.parentToolCallId !== undefined &&
        get().messages.some((message) =>
          message.role === "tool" &&
          message.toolCallId === envelope.parentToolCallId &&
          message.status === "streaming" &&
          taskDelegationId(message) !== undefined);
      const allowAfterSettlement =
        lateOutcome ||
        lateTaskSnapshot ||
        liveDelegateEvent ||
        event.type === "user_message_persisted" ||
        event.type === "compaction_end" ||
        backgroundCompactionStart ||
        manualCompactionStart ||
        advancesContextGeneration;
      if (
        !startsTurn &&
        !allowAfterSettlement &&
        incomingTurnId &&
        ((latestTurnId && incomingTurnId !== latestTurnId) ||
          (settledTurnId && incomingTurnId === settledTurnId))
      ) {
        return;
      }
      // Observe original events once, after the stale-turn gate, before frame batching.
      if (!flushingStreamUpdates && event.type !== "status") writeProgress.observe(envelope);
      if (event.type === "write_progress") return;
      if (startsTurn || manualCompactionStart || event.type === "error" || event.type === "agent_end") {
        idleRecovery.cancel(envelope.sessionId);
      }
      if (startsTurn && manualRequest) {
        set(state => releaseManualCompaction(state, envelope.sessionId, "interrupted"));
        pendingCompactionStatuses.delete(envelope.sessionId);
        compactingSessions.delete(envelope.sessionId);
      }
      if (event.type === "compaction_start") {
        if (manualCompactionStart && manualRequest && compactionId) {
          set(state => ({ manualCompactions: { ...state.manualCompactions,
            [envelope.sessionId]: { ...manualRequest, compactionId } } }));
        } else if (remoteManualStart) {
          set(state => ({ manualCompactions: { ...state.manualCompactions,
            [envelope.sessionId]: {
              requestId: 0,
              requestedAt: envelope.ts,
              ...(compactionId ? { compactionId } : {}),
            } } }));
        }
        if (event.progress) {
          const previous = get().sessionCompactions[envelope.sessionId];
          const marks = withCompactionMark(previous, compactionProgressMark(event.progress));
          if (marks === previous) return;
          set(state => ({ sessionCompactions: { ...state.sessionCompactions, [envelope.sessionId]: marks } }));
        }
        compactingSessions.add(envelope.sessionId);
      }
      if (event.type === "agent_end" || event.type === "error") {
        runtime.submittedComposerDrafts.delete(envelope.sessionId);
      }
      if (!flushingStreamUpdates) {
        if (event.type === "message_update") {
          streamUpdates.enqueue(
            `message:${envelope.sessionId}:${event.message.id}`,
            envelope,
            mergeAgentEventEnvelopes,
          );
          return;
        }
        if (event.type === "tool_update") {
          streamUpdates.enqueue(
            `tool:${envelope.sessionId}:${event.toolCallId}`,
            envelope,
          );
          return;
        }
        // Settle queued stream updates before the terminal boundary starts
        // filtering this turn, so the final Task update is not dropped.
        streamUpdates.flushNow();
      }
      if (event.type === "error" || event.type === "agent_end") {
        if (incomingTurnId) {
          settledEventTurnIds.set(envelope.sessionId, incomingTurnId);
        }
      }
      if (event.type === "user_message_persisted") {
        const sessionId = envelope.sessionId;
        const reconcile = (messages: UiMessage[]) =>
          reconcilePersistedUserMessage(
            messages,
            event.optimisticMessageId,
            event.message,
            runtime.optimisticUserMessageIds?.(sessionId),
          );
        runtime.liveSessionTranscripts.add(sessionId);
        runtime.cacheSessionTranscript(sessionId, reconcile(
          runtime.sessionTranscriptCache.get(sessionId) ??
          get().retainedTranscripts[sessionId] ??
          (get().activeSessionId === sessionId ? get().messages : []),
        ));
        set((state) => ({
          ...(state.activeSessionId === sessionId ? { messages: reconcile(state.messages) } : {}),
          retainedTranscripts: state.retainedTranscripts[sessionId]
            ? { ...state.retainedTranscripts, [sessionId]: reconcile(state.retainedTranscripts[sessionId]) }
            : state.retainedTranscripts,
        }));
        runtime.forgetOptimisticUserMessage?.(sessionId, event.optimisticMessageId);
        return;
      }
      if (event.type === "message_end" && event.replacesMessageId) {
        // Exact native stream re-key: the durable SDK entry replaces its own
        // provisional row in the caches a reselect can paint from, while a
        // generic Desktop completion never touches unrelated rows.
        if (get().activeSessionId === envelope.sessionId) {
          const cached = runtime.sessionTranscriptCache.get(envelope.sessionId);
          if (cached) {
            runtime.cacheSessionTranscript(
              envelope.sessionId,
              projectMessageEnd(cached, event),
            );
          }
        }
        if (get().retainedTranscripts[envelope.sessionId]) {
          set((state) => ({
            retainedTranscripts: {
              ...state.retainedTranscripts,
              [envelope.sessionId]: projectMessageEnd(
                state.retainedTranscripts[envelope.sessionId],
                event,
              ),
            },
          }));
        }
      }
      if (
        event.type === "message_start" ||
        event.type === "message_update" ||
        event.type === "message_end" ||
        event.type === "tool_start" ||
        event.type === "tool_update" ||
        event.type === "tool_end"
      ) {
        runtime.liveSessionTranscripts.add(envelope.sessionId);
      }
      if (event.type === "status") {
        const latestStatusTime = latestStatusTimes.get(envelope.sessionId);
        if (latestStatusTime !== undefined && envelope.ts < latestStatusTime && !advancesContextGeneration) return;
        latestStatusTimes.set(envelope.sessionId, Math.max(latestStatusTime ?? 0, envelope.ts));
        writeProgress.observe(envelope);
        set((state) => {
          const previous = state.agentStatuses[envelope.sessionId];
          const incomingGeneration = event.status.contextGeneration ?? 0;
          const previousGeneration = previous?.contextGeneration ?? 0;
          const staleContext = incomingGeneration < previousGeneration;
          const pendingGeneration =
            pendingCompactionStatuses.get(envelope.sessionId)?.contextGeneration ??
            -1;
          const checkpointPending =
            compactingSessions.has(envelope.sessionId) &&
            (incomingGeneration > previousGeneration ||
              incomingGeneration === pendingGeneration);
          if (checkpointPending) {
            pendingCompactionStatuses.set(envelope.sessionId, event.status);
          }
          const keepPreviousContext =
            previous && (staleContext || checkpointPending);
          let status = keepPreviousContext
            ? {
                ...event.status,
                contextWindow: previous.contextWindow,
                contextTokens: previous.contextTokens,
                contextUsageState: previous.contextUsageState,
                contextDisplayTokens: previous.contextDisplayTokens,
                contextImageCount: previous.contextImageCount,
                contextGeneration: previous.contextGeneration,
                contextDiagnostics: previous.contextDiagnostics,
              }
            : event.status;
          // A late checkpoint may advance context after a terminal error. Only
          // its durable ledger is new; retry/activity and turn identity are not.
          if (settledTurnId && (!incomingTurnId || incomingTurnId === settledTurnId)) {
            status = { ...status, isRunning: false, currentTurnId: undefined,
              turnStartedAt: undefined, activity: undefined };
          } else if (previous && (
            (latestStatusTime !== undefined && envelope.ts < latestStatusTime) ||
            (incomingTurnId && latestTurnId && incomingTurnId !== latestTurnId)
          )) {
            status = { ...status, isRunning: previous.isRunning,
              currentTurnId: previous.currentTurnId, turnStartedAt: previous.turnStartedAt,
              activity: previous.activity };
          }
          const owner = status.currentTurnId ?? incomingTurnId;
          const prior = previous?.modelSwitch?.turnId === owner ? previous?.modelSwitch : undefined;
          const selection = status.modelSwitch;
          const modelSwitch = !status.isRunning || !owner ? undefined : selection && selection.turnId === owner
            ? mergeModelSwitchStatus(prior, selection) : prior;
          if (selection !== modelSwitch) status = { ...status, modelSwitch };
          return {
            agentStatuses: {
              ...state.agentStatuses,
              [envelope.sessionId]: status,
            },
          };
        });
        if (incomingTurnId && incomingTurnId === latestTurnId && !settledTurnId &&
            (latestStatusTime === undefined || envelope.ts >= latestStatusTime)) {
          idleRecovery.observe(envelope.sessionId, incomingTurnId);
        }
      }
      if (event.type === "compaction_end") {
        const pendingStatus = pendingCompactionStatuses.get(envelope.sessionId);
        pendingCompactionStatuses.delete(envelope.sessionId);
        compactingSessions.delete(envelope.sessionId);
        set((state) => ({
          ...(event.ok && (!manualCompactionEnd || ownsManualRequest)
            ? {
                queuePaused: withoutRecordKey(
                  state.queuePaused,
                  envelope.sessionId,
                ),
              }
            : {}),
          ...(!event.ok && event.progress ? { sessionCompactions: { ...state.sessionCompactions,
            [envelope.sessionId]: withCompactionMark(state.sessionCompactions[envelope.sessionId], compactionProgressMark(event.progress)) } } : {}),
          ...(event.ok && event.mark
            ? {
                sessionCompactions: {
                  ...state.sessionCompactions,
                  [envelope.sessionId]: withCompactionMark(
                    state.sessionCompactions[envelope.sessionId],
                    event.mark,
                  ),
                },
              }
            : {}),
          ...(event.ok && pendingStatus
            ? {
                agentStatuses: {
                  ...state.agentStatuses,
                  [envelope.sessionId]: {
                    ...(state.agentStatuses[envelope.sessionId] ?? pendingStatus),
                    // Only commit the staged ledger, never an old retry/turn phase.
                    ...((pendingStatus.contextGeneration ?? 0) >=
                      (state.agentStatuses[envelope.sessionId]?.contextGeneration ?? 0)
                      ? {
                          contextWindow: pendingStatus.contextWindow,
                          contextTokens: pendingStatus.contextTokens,
                          contextUsageState: pendingStatus.contextUsageState,
                          contextDisplayTokens: pendingStatus.contextDisplayTokens,
                          contextImageCount: pendingStatus.contextImageCount,
                          contextGeneration: pendingStatus.contextGeneration,
                          contextDiagnostics: pendingStatus.contextDiagnostics,
                        }
                      : {}),
                  },
                },
              }
            : {}),
        }));
        if (event.ok && event.mark) {
          void flushPendingSessionConfiguration(envelope.sessionId);
          // The mark above only covers this renderer's fast path. Re-read what
          // the host persisted so a compaction row cannot stay missing until
          // the session is opened again.
          void refreshSessionCompactions(envelope.sessionId);
        }
      }
      if (
        event.type === "agent_start" ||
        event.type === "turn_start" ||
        (event.type === "compaction_start" && !backgroundCompactionStart && !manualCompactionStart)
      ) {
        set((state) => ({
          runningSessions: {
            ...state.runningSessions,
            [envelope.sessionId]: true,
          },
          sessionOutcomes: withoutRecordKey(
            state.sessionOutcomes,
            envelope.sessionId,
          ),
          latestTurnResults: withoutRecordKey(
            state.latestTurnResults,
            envelope.sessionId,
          ),
        }));
      } else if (manualCompactionStart) {
        set((state) => ({
          runningSessions: { ...state.runningSessions, [envelope.sessionId]: true },
        }));
      } else if (manualCompactionEnd && ownsManualRequest) {
        recordSettledManualCompaction(runtime, envelope.sessionId, envelope.ts);
        set((state) => ({
          ...(state.manualCompactions?.[envelope.sessionId] !== undefined
            ? { manualCompactions: withoutRecordKey(state.manualCompactions, envelope.sessionId) }
            : {}),
          runningSessions: {
            ...state.runningSessions,
            [envelope.sessionId]: false,
          },
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
        void get().refreshQueuedPrompts(envelope.sessionId);
      } else if (event.type === "agent_end" || event.type === "error") {
        set((state) => ({
          ...releaseTurnState(state, envelope.sessionId),
          latestTurnResults:
            event.type === "error" && event.error.code === "TURN_ABORTED"
              ? {
                  ...state.latestTurnResults,
                  [envelope.sessionId]: {
                    status: "completed" as const,
                    turnId: envelope.turnId ?? state.agentStatuses[envelope.sessionId]?.currentTurnId ??
                      state.latestTurnResults[envelope.sessionId]?.turnId ?? ("aborted:" + envelope.sessionId + ":" + envelope.ts),
                    finishedAt: envelope.ts,
                    errorCode: "TURN_ABORTED",
                  },
                }
              : event.type === "agent_end" &&
                  state.latestTurnResults[envelope.sessionId]?.status === "failed"
                ? state.latestTurnResults
                : {
                    ...state.latestTurnResults,
                    [envelope.sessionId]: {
                      status: event.type === "error" ? "failed" : "completed",
                      // Error events from older/native paths may omit the
                      // envelope turn ID. Keep the terminal timestamp attached
                      // to the active runtime turn instead of creating an ID
                      // that the transcript clock can never find.
                      turnId:
                        envelope.turnId ??
                        state.agentStatuses[envelope.sessionId]?.currentTurnId ??
                        `${envelope.sessionId}:${envelope.ts}`,
                      finishedAt: envelope.ts,
                      ...(event.type === "error"
                        ? { errorCode: event.error.code }
                        : {}),
                    },
                  }
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
        if (event.type === "agent_end") {
          void get().refreshQueuedPrompts(envelope.sessionId);
          if (isKnownAssistantSessionId(envelope.sessionId)) {
            const viewingThis = get().activeSessionId === envelope.sessionId && get().page === "chat";
            notifyAssistantChime("reply", { isViewingSession: viewingThis });
          }
        }
      }
      if (event.type === "planning_state") {
        // Runtime planning hints have no durable slot identity. Hydrate it from
        // the host; only plans.changed may authoritatively release a slot.
        runtime.nextPlanSyncGeneration(envelope.sessionId);
        if (event.state !== "awaiting_approval") void get().restorePendingPlan(envelope.sessionId);
        set((state) => {
          const checkpoint = mergePlanCheckpoint(
            state.planCheckpoints[envelope.sessionId],
            { ...event, sessionId: envelope.sessionId },
          );
          const activeProposal =
            event.state === "awaiting_approval" && isPendingPlan(checkpoint)
              ? checkpoint
              : undefined;
          return {
            planningStates: {
              ...state.planningStates,
              [envelope.sessionId]: event.state,
            },
            planCheckpoints: checkpoint
              ? { ...state.planCheckpoints, [envelope.sessionId]: checkpoint }
              : state.planCheckpoints,
            pendingPlans: activeProposal
              ? { ...state.pendingPlans, [envelope.sessionId]: activeProposal }
              : withoutRecordKey(state.pendingPlans, envelope.sessionId),
          };
        });
        if (event.state === "awaiting_approval") {
          const checkpoint = get().planCheckpoints[envelope.sessionId];
          if (isPendingPlan(checkpoint)) {
            openPlanArtifact(
              checkpoint,
              get().openWorkPanelTabForSession,
              get().pluginViews,
            );
          }
          void get().restorePendingPlan(envelope.sessionId);
          notifyInteractivePrompt(envelope.sessionId, "plan", {
            requestId: event.proposalId ?? checkpoint?.id,
          });
        }
        if (event.state !== "awaiting_approval") {
          void get().refreshQueuedPrompts(envelope.sessionId);
        }
      }

      if (event.type === "tool_start") {
        // Keep the first start timestamp when the same execution is redelivered.
        if (!runtime.getToolStart(event.toolCallId) &&
            !findToolCallRow(envelope.sessionId, event.toolCallId)) {
          runtime.recordToolStart(event.toolCallId, {
            toolName: event.toolName,
            args: event.args,
            createdAt: new Date(envelope.ts).toISOString(),
            ...(envelope.parentToolCallId
              ? { parentToolCallId: envelope.parentToolCallId }
              : {}),
            ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
          });
        }
      } else if (event.type === "tool_end") {
        // A tool result never opens or activates a work-panel tab: Review is a
        // user-opened surface (panel toggle or New launcher), so an agent edit
        // cannot reveal the panel even in its own session.
        set((state) => {
          const pendingPermissions = removePermissionForToolCall(
            state.pendingPermissions,
            envelope.sessionId,
            event.toolCallId,
          );
          const pendingAsks = removeAskForToolCall(
            state.pendingAsks,
            envelope.sessionId,
            event.toolCallId,
          );
          return pendingPermissions === state.pendingPermissions &&
            pendingAsks === state.pendingAsks
            ? {}
            : { pendingPermissions, pendingAsks };
        });
      }

      if (envelope.sessionId !== get().activeSessionId) {
        const toolCallRow =
          event.type === "tool_start" || event.type === "tool_end"
            ? findToolCallRow(envelope.sessionId, event.toolCallId)
            : undefined;
        // A background replay for an execution already tracked must not
        // replace its cached row with a fresh running/completed projection.
        if (
          !(event.type === "tool_start" && toolCallRow) &&
          !(event.type === "tool_end" && toolCallRow?.toolCompletedAt !== undefined)
        ) {
          runtime.cacheBackgroundTranscriptEvent(envelope);
        }
        if (event.type === "tool_end") {
          runtime.removeToolStart(event.toolCallId);
        }
        if (event.type === "tool_permission_request") {
          set((state) => ({
            pendingPermissions: enqueuePermission(state.pendingPermissions, {
              ...event.request,
              receivedAt: envelope.ts,
            }),
          }));
          notifyInteractivePrompt(envelope.sessionId, "permission", {
            requestId: event.request.requestId,
            toolName: event.request.toolName,
          });
          notifyAssistantChime("approval", { isViewingSession: false });
        } else if (event.type === "asktool_request") {
          set((state) => ({
            pendingAsks: enqueueAsk(state.pendingAsks, event.request),
          }));
          notifyInteractivePrompt(envelope.sessionId, "ask", {
            requestId: event.request.requestId,
            question: event.request.questions?.[0]?.question,
          });
        } else if (event.type === "agent_end") {
          void get().refreshSessions();
          void triggerAutoTitleSummarization(envelope.sessionId);
        } else if (event.type === "planning_state") {
          void get().refreshSessions();
        }
        return;
      }

      switch (event.type) {
        case "agent_start":
        case "turn_start":
        case "compaction_start":
          if (event.type === "compaction_start" && event.background) break;
          set({ isRunning: true });
          break;
        case "compaction_end":
          if (manualCompactionEnd && ownsManualRequest) {
            set({ isRunning: false });
          }
          if (event.ok) {
            get().showToast(i18n.t("contextCompaction.longThreadWarning"), {
              variant: "warning",
            });
            if (event.fallback) {
              // A retained-tail checkpoint is a successful recovery. The
              // summary request may have failed, but the task continued with
              // a durable, smaller context; do not present that as an error.
              get().showToast(i18n.t("contextCompaction.recovered"), {
                variant: "info",
              });
            } else if (event.reason === "overflow") {
              get().showToast(i18n.t("contextCompaction.retrying"), {
                variant: "warning",
              });
            } else if (event.reason === "manual") {
              get().showToast(i18n.t("contextCompaction.completed"), {
                variant: "info",
              });
            }
          } else if (event.error?.code !== "TURN_ABORTED") {
            get().showToast(
              i18n.t(
                event.willRetry
                  ? "contextCompaction.failedRetrying"
                  : "contextCompaction.failed",
              ),
              { variant: event.willRetry ? "warning" : "error" },
            );
          }
          break;
        case "agent_end":
          void get().refreshSessions();
          void triggerAutoTitleSummarization(envelope.sessionId);
          break;
        case "turn_end":
          break;
        case "message_start":
          set((state) =>
            event.message.role === "user"
              ? {
                  messages: reconcileUserMessageEvent(
                    state.messages,
                    event.message,
                    runtime.optimisticUserMessageIds?.(envelope.sessionId),
                  ),
                }
              : state.messages.some((message) => message.id === event.message.id)
                ? state
                : { messages: [...state.messages, event.message] },
          );
          if (event.message.role === "user") {
            runtime.forgetOptimisticUserMessage?.(envelope.sessionId, event.message.id);
          }
          break;
        case "message_update":
          set((state) => {
            const index = state.messages.findIndex(
              (message) => message.id === event.message.id,
            );
            const nextMessage = applyMessageUpdate(
              index >= 0 ? state.messages[index] : undefined,
              event,
            );
            if (index >= 0 && state.messages[index] === nextMessage) return state;
            const messages =
              index >= 0
                ? state.messages.map((message, messageIndex) =>
                    messageIndex === index ? nextMessage : message,
                  )
                : [...state.messages, nextMessage];
            return { messages };
          });
          break;
        case "message_end":
          set((state) => ({
            messages:
              event.message.role === "user"
                ? reconcileUserMessageEvent(
                    state.messages,
                    event.message,
                    runtime.optimisticUserMessageIds?.(envelope.sessionId),
                  )
                : projectMessageEnd(state.messages, event),
          }));
          if (event.message.role === "user") {
            runtime.forgetOptimisticUserMessage?.(envelope.sessionId, event.message.id);
          }
          break;
        case "tool_start":
          // A replayed start belongs to the row already tracking this execution;
          // it must not duplicate it or revive a completed row.
          if (findToolCallRow(envelope.sessionId, event.toolCallId)) break;
          set((state) => ({
            messages: [
              ...state.messages,
              {
                id: event.toolCallId,
                role: "tool",
                content: "",
                createdAt: new Date(envelope.ts).toISOString(),
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                toolArgs: event.args,
                toolStatus: "running",
                status: "streaming",
                ...(envelope.parentToolCallId
                  ? { parentToolCallId: envelope.parentToolCallId }
                  : {}),
                ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
              },
            ],
          }));
          break;
        case "tool_update":
          if (event.partialResult === undefined) break;
          set((state) => ({
            messages: state.messages.map((message) =>
              message.toolCallId === event.toolCallId &&
              message.toolStatus === "running"
                ? {
                    ...message,
                    content:
                      typeof event.partialResult === "string"
                        ? event.partialResult
                        : formatToolValue(event.partialResult),
                    toolResult: event.partialResult,
                  }
                : message,
            ),
          }));
          break;
        case "tool_end":
          // A redelivered end must not rebuild completion metadata from a start
          // record that the first delivery already removed.
          if (findToolCallRow(envelope.sessionId, event.toolCallId)?.toolCompletedAt !== undefined) {
            runtime.removeToolStart(event.toolCallId);
            break;
          }
          set((state) => {
            const toolStart = runtime.getToolStart(event.toolCallId);
            runtime.removeToolStart(event.toolCallId);
            const completedAt = new Date(envelope.ts).toISOString();
            const existing = state.messages.some(
              (message) => message.toolCallId === event.toolCallId,
            );
            const completed = {
              id: event.toolCallId,
              role: "tool" as const,
              content:
                typeof event.result === "string"
                  ? event.result
                  : JSON.stringify(event.result, null, 2),
              createdAt: toolStart?.createdAt ?? completedAt,
              toolCallId: event.toolCallId,
              ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
              ...(toolStart ? { toolArgs: toolStart.args } : {}),
              ...(toolStart?.parentToolCallId
                ? { parentToolCallId: toolStart.parentToolCallId }
                : {}),
              ...(toolStart?.agentName ? { agentName: toolStart.agentName } : {}),
              toolCompletedAt: completedAt,
              toolDurationMs: toolStart
                ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
                : 0,
              toolStatus: event.isError ? ("error" as const) : ("success" as const),
              toolResult: event.result,
              ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
              status: "complete" as const,
              isError: event.isError,
            } satisfies UiMessage;
            return {
              messages: existing
                ? state.messages.map((message) =>
                    message.toolCallId === event.toolCallId
                      ? {
                          ...message,
                          ...completed,
                          toolName: message.toolName ?? completed.toolName,
                          toolArgs: message.toolArgs ?? completed.toolArgs,
                          createdAt: message.createdAt || completed.createdAt,
                        }
                      : message,
                  )
                : [...state.messages, completed],
            };
          });
          break;
        case "tool_permission_request":
          set((state) => ({
            pendingPermissions: enqueuePermission(state.pendingPermissions, {
              ...event.request,
              receivedAt: envelope.ts,
            }),
          }));
          notifyInteractivePrompt(envelope.sessionId, "permission", {
            requestId: event.request.requestId,
            toolName: event.request.toolName,
          });
          notifyAssistantChime("approval", { isViewingSession: get().page === "chat" });
          break;
        case "asktool_request":
          set((state) => ({
            pendingAsks: enqueueAsk(state.pendingAsks, event.request),
          }));
          notifyInteractivePrompt(envelope.sessionId, "ask", {
            requestId: event.request.requestId,
            question: event.request.questions?.[0]?.question,
          });
          break;
        case "error": {
          const aborted = event.error.code === "TURN_ABORTED";
          set((state) => {
            const last = state.messages[state.messages.length - 1];
            const hasErrorMessage =
              last?.role === "assistant" &&
              (last.status === "error" || last.isError === true);
            const messages: UiMessage[] = state.messages
              .filter(
                (message) =>
                  !(
                    message.role === "assistant" &&
                    message.status === "aborted" &&
                    !message.content.trim() &&
                    !(message.thinking || "").trim()
                  ),
              )
              .map((message) =>
                message.role === "tool" && message.toolStatus === "running"
                  ? {
                      ...message,
                      toolStatus: "error" as const,
                      status: "error" as const,
                      isError: true,
                    }
                  : message.role === "assistant" &&
                      message.status === "streaming"
                    ? {
                        ...message,
                        status: aborted
                          ? ("aborted" as const)
                          : ("error" as const),
                      }
                    : message,
              );
            return {
              error: null,
              errorCode: null,
              errorRetriable: null,
              ...(event.error.code === "CONTEXT_TOO_LARGE" || event.error.code === "CONTEXT_COMPACTION_FAILED"
                ? { queuePaused: { ...state.queuePaused, [envelope.sessionId]: event.error.code === "CONTEXT_TOO_LARGE" ? "context-too-large" as const : "context-compaction-failed" as const } }
                : {}),
              messages:
                aborted || hasErrorMessage
                  ? messages
                  : [...messages, assistantErrorMessage(event.error)],
            };
          });
          break;
        }
        default:
          break;
      }
    },
  };
}
