import { advanceTranscriptTurnLatch } from "../../../lib/transcript-live-turn";
import { ToolDetailSessionContext } from "../../../lib/tool-detail-session-context";
import { assistantVisibleMessages } from "../../../lib/assistant-visible-messages";
import { useAssistantWithdrawal } from "../../../components/AssistantWithdrawalDialog";
import { createAssistantFollowUpPrefill } from "../../../lib/assistant-work-overview";
import { assistantWorkLink } from "../../../lib/assistant-work-links";
import { dispatchAssistantDropItems } from "../../../lib/assistant-drop-bridge";
import { setAssistantReplyQuote } from "../../../lib/assistant-reply-quote";
import { api } from "../../../lib/api";
import { composerDropItems, hasComposerFileDrag } from "../../../lib/composer-drop";
import { useAssistantExecution } from "./AssistantExecution";
import { AssistantReadReceiptContext } from "./AssistantReadReceipt";
import { AssistantTimeProvider } from "./AssistantTimeMarker";
import {
  Fragment,
  memo,
  useMemo,
  useRef,
  useContext,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Upload } from "lucide-react";
import { AssistantPresentationContext, useAssistantPresentation } from "../../../lib/assistant-presentation";
import { isTaskProgressEnabled, latestTaskProgress } from "@asterdesk/shared";
import "./assistant-conversation.css";
import "./conversation-time.css";
import { AssistantChatTasks } from "../../../components/AssistantChatTasks";
import { AssistantStatusMood } from "../../../components/AssistantStatusMood";
import { AssistantTopRightBar } from "../../../components/AssistantTopRightBar";
import { useTranslation } from "react-i18next";
import type { AgentActivity, PlanningState, UiMessage } from "@asterdesk/shared";
import { proposalKindForMode } from "@asterdesk/shared";
import { ConversationMinimap } from "../../../components/ConversationMinimap";
import { SideAskMinimap } from "../../../components/SideAskMinimap";
import { PermissionCard } from "../../../components/PermissionCard";
import { TooltipButton } from "../../../components/ui";
import { TurnOutcomeCard } from "../../../components/TurnOutcomeCard";
import { IconArrowDown, IconWifi } from "../../../components/icons";
import { useAppStore } from "../../../stores/app-store";
import type { PendingPermission } from "../../../lib/pending-permissions";
import {
  hasRenderableActivity,
  PlanningIndicator,
  RunActivityIndicator,

} from "./ActivityGroup";
import { TranscriptRow, transcriptEntryKey, useSettledTranscriptRows } from "./AssistantTurn";
import { latestRevealMessageId, StreamingRevealContext } from "../../../lib/streaming-text";
import { useTranscriptScroll } from "./hooks/useTranscriptScroll";
import {
  resolveTranscriptRunning,
  transcriptHasLiveTurn,
} from "../../../lib/transcript-live-turn";
import type { TranscriptSearchTarget } from "../../../lib/transcript-reading";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { DisclosureAnchorContext } from "../../../lib/disclosure-anchor-context";
import { conversationPlainText } from "../../../lib/chat-transcript-text";
import {
  TranscriptMenuProvider,
  useChatTextActions,
  useTranscriptMenu,
} from "./TranscriptMenu";
import { conversationMenuItems } from "./menu-items";
import { TurnProcessLabel } from "./TurnProcess";
import { TurnProcessTimingContext, TurnProcessDisclosureContext, type TurnProcessDisclosures } from "../../../lib/turn-process-context";
import {
  firstTurnRequest,
  projectRuntimeTurnTimings,
  requestOwnsRuntimeTurn,
  projectTurnProcess,
  turnProcessStepCount,
  type RuntimeTurnTiming,
} from "../../../lib/turn-process";

type ChatTranscriptProps = {
  sessionId: string | undefined;
  messages: UiMessage[];
  /** Physical page progress before assistant-only presentation filtering. */
  historyPageHead?: string;
  hasMoreBefore?: boolean;
  onLoadOlder?: () => Promise<void>;
  isRunning: boolean;
  pendingPermission?: PendingPermission;
  /** Requests waiting behind this one, from other delegates (ADR 0062). */
  queuedPermissions?: number;
  askPending?: boolean;
  planningState?: PlanningState;
  /**
   * Whether this instance's retained pane is the one on screen (ADR 0137). A
   * hidden pane keeps its DOM and scroll offset but must not chase the stream
   * or re-anchor, because its scroller has no visible viewport to correct.
   */
  paneVisible?: boolean;
  searchTarget?: TranscriptSearchTarget | null;
  readingWindow?: boolean;
  hasMoreAfter?: boolean;
  onLoadNewer?: () => Promise<void>;
  onReturnToLatest?: () => void;
  navigationLoading?: boolean;
  /** Initial durable history read; only an empty cold entry conceals its rows. */
  sessionLoading?: boolean;
  /** Whether the pane belongs to a session with durable history. */
  settleInitial?: boolean;
};

/**
 * The transcript facade only mounts the right-click menu provider: the
 * scroller's own background menu has to consume that context, and a component
 * cannot read a provider it renders itself.
 */
export const ChatTranscript = memo(function ChatTranscript(
  props: ChatTranscriptProps,
) {
  const assistant = useAssistantPresentation(props.sessionId);
  // Presentation only: preserve the original messages for model context and audit.
  const visibleMessages = useMemo(() => assistantVisibleMessages(props.messages, assistant), [assistant, props.messages]);
  // The transcript may show a historical page; use the complete session projection
  // so older task cards stay hidden even when the newest receipt is off-page.
  const latestProgressTaskId = useAppStore((state) => {
    if (!isTaskProgressEnabled(state.plugins, state.workspace?.path)) return undefined;
    if (!props.sessionId) return latestTaskProgress(props.messages)?.taskId;
    const sessionMessages = state.activeSessionId === props.sessionId
      ? state.messages
      : state.retainedTranscripts[props.sessionId] ?? props.messages;
    return latestTaskProgress(sessionMessages)?.taskId;
  });
  return (
    <AssistantPresentationContext.Provider value={assistant}>
    <ToolDetailSessionContext.Provider value={props.sessionId}>
    <TranscriptMenuProvider>
      <AssistantTimeProvider messages={visibleMessages} conversation={!assistant}>
        {assistant ? <TranscriptBody {...props} currentProgressTaskId={latestProgressTaskId} messages={visibleMessages} historyPageHead={props.messages[0]?.id} /> : <TranscriptBody {...props} currentProgressTaskId={latestProgressTaskId} />}
      </AssistantTimeProvider>
    </TranscriptMenuProvider>
    </ToolDetailSessionContext.Provider>
    </AssistantPresentationContext.Provider>
  );
});

function TranscriptBody({
  sessionId,
  messages,
  currentProgressTaskId,
  historyPageHead,
  hasMoreBefore = false,
  onLoadOlder,
  isRunning,
  pendingPermission,
  queuedPermissions = 0,
  askPending = false,
  planningState,
  paneVisible = true,
  searchTarget = null,
  readingWindow = false,
  hasMoreAfter = false,
  onLoadNewer,
  onReturnToLatest,
  navigationLoading = false,
  sessionLoading = false,
  settleInitial = false,
}: ChatTranscriptProps & { currentProgressTaskId: string | undefined }) {
  const assistant = useContext(AssistantPresentationContext);
  const withdrawal = useAssistantWithdrawal(sessionId);
  const { t } = useTranslation();
  const openTranscriptMenu = useTranscriptMenu();
  const { copyText, selectText } = useChatTextActions();
  // The desktop runtime can briefly clear the coarse running flag while a
  // provider request is being rebuilt. Keep the transcript in its running
  // layout as long as the phase status is still present; otherwise the
  // waiting placeholder is removed for one render and added back on the next,
  // which moves the pinned viewport up and down during reconnects.
  const agentActivity = useAppStore((state) =>
    sessionId ? state.agentStatuses[sessionId]?.activity : undefined,
  );
  // During provider reconnect the runtime can clear `runningSessions` and the
  // phase payload for a render before publishing the next status. The current
  // turn id is the durable anchor for that gap; keep the same transcript lane
  // mounted so the waiting row is replaced in place instead of removing and
  // re-adding a block that moves every message around it.
  const runtimeTurnId = useAppStore((state) =>
    sessionId ? state.agentStatuses[sessionId]?.currentTurnId : undefined,
  );
  const runtimeTurnStartedAt = useAppStore((state) =>
    sessionId ? state.agentStatuses[sessionId]?.turnStartedAt : undefined,
  );
  const latestTurnResult = useAppStore((state) =>
    sessionId ? state.latestTurnResults[sessionId] : undefined,
  );
  const manualCompaction = useAppStore((state) =>
    sessionId ? state.manualCompactions[sessionId] : undefined,
  );
  const manualCompactionSince = manualCompaction?.requestedAt;
  // Whether the runtime has published any status for this session yet. Until it
  // has, the store cannot tell "idle" apart from "not reported yet", so the
  // transcript's own streaming rows decide the layout instead.
  const runtimeReported = useAppStore((state) =>
    sessionId
      ? state.agentStatuses[sessionId] !== undefined ||
        state.latestTurnResults[sessionId] !== undefined
      : false,
  );
  const request = firstTurnRequest(messages);
  // A provider reconnect can clear both `runningSessions` and the phase status
  // for one or more commits. Keep the live turn identity across that gap so
  // the layout/effect path does not interpret it as an actual turn end and
  // scroll the pane to the smaller bottom. The latch is released by the
  // terminal result, then a future turn can acquire it again.
  const runtimeTurnLatchRef = useRef<{
    sessionId?: string;
    requestId?: string;
    turnId?: string;
    active: boolean;
  }>({ sessionId, active: false });
  const confirmedAbort = latestTurnResult?.errorCode === "TURN_ABORTED" &&
    (runtimeTurnId ? latestTurnResult.turnId === runtimeTurnId : !isRunning);
  // Manual compaction uses the session busy flag but does not reopen the
  // settled conversational request or restart its elapsed clock.
  const runtimeSignal = !confirmedAbort &&
    manualCompaction === undefined &&
    !(agentActivity?.phase === "compacting" && agentActivity.reason === "manual") &&
    !(runtimeTurnId && runtimeTurnId === latestTurnResult?.turnId) &&
    (isRunning || agentActivity !== undefined || runtimeTurnId !== undefined);
  runtimeTurnLatchRef.current = manualCompaction
    ? { sessionId, active: false }
    : advanceTranscriptTurnLatch(runtimeTurnLatchRef.current, {
      sessionId, requestId: request?.id, runtimeTurnId, runtimeSignal,
      terminalTurnId: latestTurnResult?.turnId, confirmedAbort,
    });
  const transcriptRunning = manualCompaction === undefined && resolveTranscriptRunning({
    readingWindow,
    runtimeSignal,
    latched: runtimeTurnLatchRef.current.active,
    runtimeReported,
    hasLiveTurn: transcriptHasLiveTurn(messages),
  });
  const approvalPending = useAppStore((state) =>
    Boolean(
      sessionId && state.pendingPlans[sessionId]?.status === "pending",
    ),
  );
  // Plan and Goal both project `planning`; the durable mode names which
  // contract is being written, so the indicator can use that kind's copy.
  const planningKind = useAppStore(
    (state) =>
      proposalKindForMode(
        state.sessions.find((session) => session.id === sessionId)?.mode ??
          "agent",
      ) ?? "plan",
  );
  const workspacePath = useAppStore((state) => state.workspace?.path);
  const compactions = useAppStore((state) =>
    sessionId ? state.sessionCompactions[sessionId] : undefined,
  );
  // A manual operation owns one tail indicator, even when it adopts a pending
  // background checkpoint whose durable presentation anchor is inside history.
  // Keep those marks in the store for recovery; only defer their historical row.
  const transcriptCompactions = useMemo(() => manualCompaction
    ? compactions?.filter(mark => mark.phase === undefined ||
      (manualCompaction.compactionId !== undefined
        ? mark.id !== manualCompaction.compactionId
        : mark.phase !== "running"))
    : compactions, [compactions, manualCompaction]);
  const timingRef = useRef<{ sessionId?: string; requestId?: string; timings: ReadonlyMap<string, RuntimeTurnTiming> }>({ sessionId, timings: new Map() });
  if (timingRef.current.sessionId !== sessionId) timingRef.current = { sessionId, timings: new Map() };
  timingRef.current.timings = projectRuntimeTurnTimings(
    // Idle history must not seed a pending clock for a later background turn.
    timingRef.current.timings, readingWindow || !transcriptRunning ? undefined : request,
    transcriptRunning ? runtimeTurnId : undefined, latestTurnResult,
    transcriptRunning ? runtimeTurnStartedAt : undefined,
    messages, timingRef.current.requestId,
  );
  if (!readingWindow && transcriptRunning) timingRef.current.requestId = request?.id;
  // Keep the live lane/runway mounted, but do not move an old runtime phase
  // under a new prompt whose turn identity has not been acknowledged yet.
  const requestOwnsRuntime = requestOwnsRuntimeTurn(
    request ? timingRef.current.timings.get(request.id) : undefined, runtimeTurnId,
  );
  // Disclosure choices also survive navigation and history page replacement.
  const disclosuresRef = useRef<{ sessionId?: string; choices: TurnProcessDisclosures }>({ sessionId, choices: new Map() });
  if (disclosuresRef.current.sessionId !== sessionId) disclosuresRef.current = { sessionId, choices: new Map() };
  const {
    scrollRef,
    wrapRef,
    contentRef,
    historyBoundaryRef,
    loadingOlder,
    showJump,
    historyEntries,
    tailEntry,
    tailAfterEntries,
    minimapMessages,
    hasEarlierHistory,
    transcriptOverlayCovering,
    coldEntryLoading,
    handleScroll,
    revealEarlierHistory,
    jumpToLatest,
    disclosureAnchorNotifier,
  } = useTranscriptScroll({
    sessionId,
    messages,
    historyPageHead,
    compactions: transcriptCompactions,
    hasMoreBefore,
    onLoadOlder,
    sessionLoading,
    settleInitial,
    // A retry phase is transient; the scroll owner follows the live turn
    // instead of a latched reconnect record.
    isRunning: transcriptRunning,
    pendingPermission,
    askPending,
    approvalPending,
    planningState,
    paneVisible,
    searchTarget,
    readingWindow,
    disableSubmittedRunway: assistant,
  });
  // Preparation gates floating controls on warm entries too, never their body.
  const veilCovering = transcriptOverlayCovering;

  const lastEntry = tailEntry;
  // The live timing row owns the turn header while the assistant turn is
  // active, so it must use the same step projection as TurnProcess. Previously
  // this row rendered only elapsed time; the count appeared only after the
  // settled TurnProcess header was mounted, which made steps look delayed
  // until pause.
  const runtimeStepCount = lastEntry?.kind === "assistant-turn"
    ? (() => {
        const { process, responses } = projectTurnProcess(lastEntry);
        const responseStarted = responses.some((part) =>
          Boolean(part.message.content.trim()),
        );
        return turnProcessStepCount(
          process.filter((part) =>
            part.kind !== "message" || part.message.role !== "user",
          ),
          "compact",
          transcriptRunning,
          responseStarted,
        );
      })()
    : 0;
  const lastTurnPart =
    lastEntry?.kind === "assistant-turn" ? lastEntry.parts.at(-1) : undefined;
  const activeToolGroup =
    transcriptRunning &&
    lastTurnPart?.kind === "activity" &&
    hasRenderableActivity(lastTurnPart.items);
  const assistantIsAnswering =
    lastTurnPart?.kind === "message" &&
    lastTurnPart.message.status === "streaming" &&
    Boolean((lastTurnPart.message.content || "").trim());
  const specializedActivity = requestOwnsRuntime ? agentActivity : undefined;
  const hasSpecializedActivity = specializedActivity !== undefined;
  // A reconnect is transient: the phase row reports the attempt while it is
  // happening and empties as soon as the provider resumes, so the resumed
  // thinking/answer continues where the reconnect text was. A retry outranks
  // tool activity — a provider that dropped mid-batch must still say so.
  const reconnecting =
    specializedActivity?.phase === "retrying" ||
    (specializedActivity?.phase === "waiting-model" &&
      specializedActivity.retryAttempt !== undefined);
  // A final text/tool event can beat the status update that clears waiting.
  // A later retry still owns its slot above any output from the old attempt.
  const outputAt = lastTurnPart?.kind === "activity" && activeToolGroup
    ? lastTurnPart.items.at(-1)?.message.createdAt
    : lastTurnPart?.kind === "message" && lastTurnPart.message.role === "assistant" &&
      lastTurnPart.message.content.trim() ? lastTurnPart.message.createdAt : undefined;
  const waitingReplaced = specializedActivity?.phase === "waiting-model" &&
    outputAt !== undefined && Date.parse(outputAt) >= specializedActivity.since;
  const showRunActivity =
    transcriptRunning &&
    hasSpecializedActivity &&
    !waitingReplaced &&
    !pendingPermission &&
    !askPending &&
    !approvalPending &&
    !assistantIsAnswering &&
    // A suspended wait is the one phase an activity row cannot replace:
    // the Task row already there is finished input, and the parent has no
    // output of its own until a delegate wakes it. Hiding the row after a
    // fan-out left the user unable to see that anything waited.
    (reconnecting || !activeToolGroup ||
      specializedActivity?.phase === "waiting-subagents");
  // The same request-based clock covers quiet pre-token time and streamed work.
  // Never add a second WorkingIndicator beside the whole-turn header.
  const showPendingTurn = transcriptRunning && lastEntry?.kind !== "assistant-turn";
  // Same pre-stream slot as Working: once tools or an answer exist, activity
  // rows carry the live state so a Planning label does not sit orphaned above
  // the composer. The Composer mode chip keeps pulsing for the turn.
  const showPlanning =
    transcriptRunning &&
    requestOwnsRuntime &&
    planningState === "planning" &&
    !approvalPending &&
    !pendingPermission &&
    !askPending &&
    !activeToolGroup &&
    !assistantIsAnswering &&
    !hasSpecializedActivity;

  // The pre-stream lane carries the live runtime phase. Once the assistant
  // entry exists, its TurnProcess owns the same slot in place, so a retry row
  // is never re-parented and never outlives the reconnect it describes.
  const hasAssistantTail = tailEntry?.kind === "assistant-turn";
  const steeringIsNewest =
    lastTurnPart?.kind === "message" &&
    lastTurnPart.message.role === "user" &&
    lastTurnPart.message.steering === true;
  const promptAfterTail =
    steeringIsNewest ||
    tailAfterEntries.some(
      (entry) => entry.kind === "message" && entry.message.role === "user",
    );
  const runtimeStatusLane =
    !readingWindow &&
    transcriptRunning &&
    (!hasAssistantTail || promptAfterTail);
  // Dock the live phase below the prompt that owns it, not above the turn.
  const runtimeStatusDocked = runtimeStatusLane && promptAfterTail;
  // A retry can publish an error/idle status for one commit before the next
  // provider attempt publishes its running status. Keeping the lane mounted
  // replaces the row in place instead of removing and re-adding a block.
  const runtimeStatusBeforeError =
    runtimeStatusLane &&
    !runtimeStatusDocked &&
    tailEntry?.kind === "assistant-error";
  // The live retry/waiting phase is the only reconnect surface. Other provider
  // phases belong to the turn's collapsible process details; keeping them out
  // of this lane prevents recovery/compaction rows from appearing beside the
  // elapsed header and then shifting the answer when that phase changes.
  // Planning keeps its existing goal slot for now.
  const compactionHasOwnRow = specializedActivity?.phase === "compacting" &&
    compactions?.some(mark => mark.phase === "running");
  const processRuntimePhase = showRunActivity && specializedActivity && !compactionHasOwnRow
    ? <RunActivityIndicator activity={specializedActivity} />
    : null;
  // The live phase is the only reconnect surface: nothing is latched past the
  // attempt that produced it.
  const runtimePhase = processRuntimePhase ?? (
    showPlanning ? <PlanningIndicator kind={planningKind} /> : null
  );
  const delegatedWorkerIds = useMemo(() => {
    if (!assistant) return new Set<string>();
    const ids = new Set<string>();
    for (const msg of messages) {
      const link = assistantWorkLink(msg);
      if (link?.sessionId) ids.add(link.sessionId);
    }
    return ids;
  }, [assistant, messages]);
  const hasActiveDelegation = useAppStore((state) => {
    if (!assistant || delegatedWorkerIds.size === 0) return false;
    for (const id of delegatedWorkerIds) {
      if (state.runningSessions[id] || (state.pendingPermissions[id]?.length ?? 0) > 0) return true;
    }
    return false;
  });
  const execution = useAssistantExecution(assistant && paneVisible ? sessionId : undefined,
    request?.id, historyEntries, tailEntry, tailAfterEntries, assistant && paneVisible && transcriptRunning ? {
      turnId: runtimeTurnId,
      turnStartedAt: runtimeTurnStartedAt,
      entry: hasAssistantTail ? tailEntry : undefined,
      activity: specializedActivity,
      startedAt: request ? timingRef.current.timings.get(request.id)?.startedAt ?? Date.parse(request.createdAt) : runtimeTurnStartedAt,
      waitingFor: pendingPermission || approvalPending ? "confirmation" : askPending ? "answer" : undefined,
    } : undefined);
  const runtimeStatusRow = runtimeStatusLane ? (assistant ? null : (
    <div
      className="transcript-runtime-status"
      data-pending-turn={showPendingTurn ? "true" : undefined}
      data-phase-empty={runtimePhase === null ? "true" : undefined}
      role="status"
      aria-live="polite"
    >
      <div className="transcript-runtime-timing">
        <TurnProcessLabel
          timing={(request && timingRef.current.timings.get(request.id)) ||
            { startedAt: request ? Date.parse(request.createdAt) : undefined }}
          status={transcriptRunning
            ? "running"
            : latestTurnResult?.status === "failed" ? "failed" : "settled"}
          count={runtimeStepCount}
        />
      </div>
      <div
        className="transcript-runtime-phase"
        aria-hidden={runtimePhase === null}
      >
        {runtimePhase}
      </div>
    </div>
  )) : null;

  const historyRows = useSettledTranscriptRows(historyEntries, transcriptRunning, currentProgressTaskId);
  const afterRows = useSettledTranscriptRows(tailAfterEntries, transcriptRunning, currentProgressTaskId);
  const terminalTiming = !readingWindow && !transcriptRunning &&
    tailEntry?.kind === "assistant-error" &&
    latestTurnResult?.status === "failed" &&
    request &&
    Number.isFinite(timingRef.current.timings.get(request.id)?.endedAt) ? (
    <div className="transcript-runtime-timing transcript-terminal-timing" aria-label={t("chat.turnFailed")}>
      <TurnProcessLabel
        timing={timingRef.current.timings.get(request.id) ?? {}}
        status="failed"
      />
    </div>
  ) : null;

  /*
    The background menu answers the right-clicks no row claimed: the space below
    the last turn, a system row, a permission or outcome card. It reads the
    conversation rather than one message, so it is the only surface that can
    copy the whole thread.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const workPill = assistant
      ? targetEl?.closest<HTMLElement>("[data-assistant-work-followup]")
      : null;
    const workTitle = workPill?.dataset.assistantWorkTitle?.trim();
    const quoteNode = assistant
      ? targetEl?.closest<HTMLElement>("[data-assistant-quote-id], .message-row.user[data-message-id]")
      : null;
    const quoteMessageId = quoteNode?.dataset.assistantQuoteId ?? quoteNode?.dataset.messageId;
    const quoteMessage = quoteMessageId ? messages.find((m) => m.id === quoteMessageId) : undefined;
    const quoteContent = quoteMessage?.content?.trim() ?? "";
    openTranscriptMenu(event, {
      label: t("chat.conversationMenu"),
      items: conversationMenuItems({
        t,
        conversation: conversationPlainText(messages, {
          user: t("chat.speakerYou"),
          assistant: t("chat.speakerAssistant"),
        }),
        scrollRef,
        contentRef,
        actions: { copyText, selectText },
        replyQuote: assistant && sessionId && quoteMessage && quoteContent ? {
          label: "引用回复",
          onSelect: () => {
            setAssistantReplyQuote({
              sessionId,
              messageId: quoteMessage.id,
              role: quoteMessage.role === "user" ? "user" : "assistant",
              excerpt: quoteContent,
              createdAt: quoteMessage.createdAt,
            });
            document.querySelector<HTMLElement>(".composer-input")?.focus({ preventScroll: true });
          },
        } : undefined,
        viewExecution: execution.menuAction(event.target),
        withdrawRound: assistant ? {
          disabled: transcriptRunning || readingWindow || !messages.some((message) => message.role === "user"),
          onSelect: withdrawal.request,
        } : undefined,
        followUpWork: assistant && sessionId && workTitle ? {
          label: t("sessionCollaboration.followUpWork"),
          onSelect: () => {
            useAppStore.setState({
              composerPrefill: createAssistantFollowUpPrefill(
                sessionId,
                t("sessionCollaboration.followUpDraft", { name: workTitle }),
              ),
            });
          },
        } : undefined,
        onReturnToLatest: () => {
          onReturnToLatest?.();
          jumpToLatest();
        },
      }),
    });
  };

  const [dropOverlayActive, setDropOverlayActive] = useState(false);
  const handleConversationDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!assistant || !sessionId || readingWindow || !hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropOverlayActive(true);
  };
  const handleConversationDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!assistant || !sessionId || readingWindow || !hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dropOverlayActive) setDropOverlayActive(true);
  };
  const handleConversationDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) return;
    setDropOverlayActive(false);
  };
  const handleConversationDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!assistant || !sessionId || readingWindow || !hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropOverlayActive(false);
    const items = composerDropItems(event.dataTransfer, api.getDroppedFilePath);
    const directories = items.filter((item) => item.isDirectory);
    const files = items.filter((item) => !item.isDirectory);
    dispatchAssistantDropItems({ sessionId, files, directories });
  };

  return (
    <AssistantReadReceiptContext.Provider value={execution.receipt}>
    <StreamingRevealContext.Provider value={latestRevealMessageId(messages, paneVisible && !readingWindow)}>
    <TranscriptSearchContext.Provider value={searchTarget}>
    {withdrawal.dialog}
    {execution.dialog}
    <TurnProcessDisclosureContext.Provider key={sessionId} value={disclosuresRef.current.choices}>
    <TurnProcessTimingContext.Provider value={timingRef.current.timings}>
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
    <div
      className={`thread-wrap${assistant ? " assistant-conversation" : ""}`}
      ref={wrapRef}
      data-transcript-settling={veilCovering ? "true" : undefined}
      onDragEnter={handleConversationDragEnter}
      onDragOver={handleConversationDragOver}
      onDragLeave={handleConversationDragLeave}
      onDrop={handleConversationDrop}
    >
      {dropOverlayActive ? (
        <div className="assistant-chat-drop-overlay" role="status" aria-live="polite">
          <div className="assistant-chat-drop-card">
            <Upload size={22} aria-hidden="true" />
            <span>松开以附带文件或图片发送给助手</span>
          </div>
        </div>
      ) : null}
      {assistant && sessionId && paneVisible && !readingWindow ? (
        <>
          <AssistantStatusMood
            runProgressKey={execution.progressKey}
            isRunning={transcriptRunning}
            hasActiveDelegation={hasActiveDelegation}
            waitingConfirmation={Boolean(pendingPermission || approvalPending || askPending)}
          />
          <AssistantTopRightBar key={`bar:${sessionId}`} sessionId={sessionId} />
        </>
      ) : null}
      {/* Retain the rail alongside its pane. Recreating hundreds of markers on
        * every reveal invalidates layout immediately after the scroll owner has
        * measured it. Inactive rails disconnect observers and never read geometry. */}
      <ConversationMinimap
        active={paneVisible && !veilCovering}
        hidden={assistant}
        scrollRef={scrollRef}
        messages={minimapMessages}
        hasEarlier={hasEarlierHistory}
        loadingEarlier={loadingOlder}
        onRevealEarlier={revealEarlierHistory}
      />
      {paneVisible && !veilCovering ? (
        <SideAskMinimap sessionId={sessionId} scrollRef={scrollRef} />
      ) : null}
      <div
        className="thread-scroll"
        ref={scrollRef}
        data-scroll-owner="transcript"
        onContextMenu={onContextMenu}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-busy={coldEntryLoading || undefined}
      >
        <div className="thread-content" ref={contentRef}>
          {coldEntryLoading ? (
            <div className="transcript-cold-entry-loading" role="status">{t("chat.loadingSession")}</div>
          ) : null}
          <div
            ref={historyBoundaryRef}
            className="transcript-history-loading"
            role="status"
            aria-live="polite"
            aria-hidden={!loadingOlder}
          >
            {loadingOlder ? t("chat.loadingEarlierMessages") : null}
          </div>
          {[
            ...historyRows,
            <Fragment key="status:before-tail">
              {terminalTiming}
              {runtimeStatusBeforeError ? runtimeStatusRow : null}
            </Fragment>,
            tailEntry ? (
              <TranscriptRow key={`row:${transcriptEntryKey(tailEntry)}`} entry={tailEntry}
                isRunning={tailEntry.kind === "message" && transcriptRunning}
                isActive={hasAssistantTail && transcriptRunning}
                isLatestSettledTurn={assistant && hasAssistantTail && !transcriptRunning && !promptAfterTail && !readingWindow && tailAfterEntries.length === 0}
                currentProgressTaskId={currentProgressTaskId}
                runtimePhase={hasAssistantTail && !promptAfterTail && processRuntimePhase ? processRuntimePhase : undefined}
              />
            ) : null,
            runtimeStatusLane && !runtimeStatusDocked && !runtimeStatusBeforeError
              ? <Fragment key="status:after-tail">{runtimeStatusRow}</Fragment> : null,
            ...afterRows,
          ]}
          {!readingWindow && manualCompactionSince !== undefined ? (
            <div className="transcript-runtime-phase" data-manual-compaction-pending
              data-compaction-id={manualCompaction?.compactionId} role="status">
              <RunActivityIndicator activity={{ phase: "compacting", since: manualCompactionSince, reason: "manual" }} />
            </div>
          ) : null}
          {execution.waiting}
          {runtimeStatusDocked ? (assistant ? null : (
            <div
              className="transcript-runtime-status"
              data-docked-prompt="true"
              data-phase-empty={runtimePhase === null ? "true" : undefined}
              role="status"
              aria-live="polite"
            >
              <div
                className="transcript-runtime-phase"
                aria-hidden={runtimePhase === null}
              >
                {runtimePhase}
              </div>
            </div>
          )) : null}
          {hasMoreAfter ? (
            <button
              type="button"
              className="transcript-load-later"
              disabled={navigationLoading}
              onClick={() => void onLoadNewer?.()}
            >
              {t("chat.loadLaterMessages")}
            </button>
          ) : null}
          {!readingWindow && !transcriptRunning ? (
            <TurnOutcomeCard
              messages={messages}
              result={latestTurnResult}
            />
          ) : null}
          {assistant && sessionId && paneVisible && !readingWindow ? <AssistantChatTasks key={sessionId} sessionId={sessionId} hideReminderTrigger /> : null}
          {pendingPermission ? (
            <PermissionCard
              key={pendingPermission.requestId}
              permission={pendingPermission}
              queued={queuedPermissions}
            />
          ) : null}
        </div>
      </div>
      {navigationLoading && !coldEntryLoading ? (
        <div className="transcript-navigation-loading" role="status">{t("chat.loadingSession")}</div>
      ) : null}
      {showJump && !veilCovering ? (
        <TooltipButton
          className="jump-latest-btn"
          ariaLabel={t("chat.scrollToBottom")}
          tooltip={t("chat.scrollToBottom")}
          onClick={() => {
            onReturnToLatest?.();
            jumpToLatest();
          }}
        >
          <IconArrowDown size={14} />
        </TooltipButton>
      ) : null}
    </div>
    </DisclosureAnchorContext.Provider>
    </TurnProcessTimingContext.Provider>
    </TurnProcessDisclosureContext.Provider>
    </TranscriptSearchContext.Provider>
    </StreamingRevealContext.Provider>
    </AssistantReadReceiptContext.Provider>
  );
}
