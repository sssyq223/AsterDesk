import { memo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import type { PlanningState, UiMessage } from "@asterdesk/shared";
import { proposalKindForMode } from "@asterdesk/shared";
import { ConversationMinimap } from "../../../components/ConversationMinimap";
import { SideAskMinimap } from "../../../components/SideAskMinimap";
import { PermissionCard } from "../../../components/PermissionCard";
import { TooltipButton } from "../../../components/ui";
import { TurnOutcomeCard } from "../../../components/TurnOutcomeCard";
import { IconArrowDown } from "../../../components/icons";
import { useAppStore } from "../../../stores/app-store";
import type { PendingPermission } from "../../../lib/pending-permissions";
import { TRANSCRIPT_SKELETON_ROWS } from "../../../lib/transcript-settle";
import {
  hasRenderableActivity,
  PlanningIndicator,
  RunActivityIndicator,
} from "./ActivityGroup";
import { TranscriptHistory, TranscriptTail } from "./AssistantTurn";
import { useTranscriptScroll } from "./hooks/useTranscriptScroll";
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
import { firstTurnRequest, projectRuntimeTurnTimings, type RuntimeTurnTiming } from "../../../lib/turn-process";

type ChatTranscriptProps = {
  sessionId: string | undefined;
  messages: UiMessage[];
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
};

/**
 * The transcript facade only mounts the right-click menu provider: the
 * scroller's own background menu has to consume that context, and a component
 * cannot read a provider it renders itself.
 */
export const ChatTranscript = memo(function ChatTranscript(
  props: ChatTranscriptProps,
) {
  return (
    <TranscriptMenuProvider>
      <TranscriptBody {...props} />
    </TranscriptMenuProvider>
  );
});

function TranscriptBody({
  sessionId,
  messages,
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
}: ChatTranscriptProps) {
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
  if (runtimeTurnLatchRef.current.sessionId !== sessionId) {
    runtimeTurnLatchRef.current = { sessionId, active: false };
  }
  const runtimeSignal =
    isRunning || agentActivity !== undefined || runtimeTurnId !== undefined;
  if (runtimeSignal) {
    runtimeTurnLatchRef.current.active = true;
    runtimeTurnLatchRef.current.requestId = request?.id;
    runtimeTurnLatchRef.current.turnId =
      runtimeTurnId ?? runtimeTurnLatchRef.current.turnId;
  } else if (
    runtimeTurnLatchRef.current.active &&
    runtimeTurnLatchRef.current.turnId &&
    latestTurnResult?.turnId === runtimeTurnLatchRef.current.turnId
  ) {
    runtimeTurnLatchRef.current.active = false;
  }
  const transcriptRunning =
    !readingWindow && (runtimeSignal || runtimeTurnLatchRef.current.active);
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
  const timingRef = useRef<{ sessionId?: string; timings: ReadonlyMap<string, RuntimeTurnTiming> }>({ sessionId, timings: new Map() });
  if (timingRef.current.sessionId !== sessionId) timingRef.current = { sessionId, timings: new Map() };
  timingRef.current.timings = projectRuntimeTurnTimings(
    timingRef.current.timings, readingWindow ? undefined : request,
    transcriptRunning ? runtimeTurnId : undefined, latestTurnResult,
    transcriptRunning ? runtimeTurnStartedAt : undefined,
  );
  // Lives above Tail/History: moving a turn between them remounts its row.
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
    hydrationBounded,
    veilCovering,
    veilPhase,
    handleScroll,
    revealEarlierHistory,
    jumpToLatest,
    disclosureAnchorNotifier,
  } = useTranscriptScroll({
    sessionId,
    messages,
    compactions,
    hasMoreBefore,
    onLoadOlder,
    isRunning: transcriptRunning,
    pendingPermission,
    askPending,
    approvalPending,
    planningState,
    paneVisible,
    searchTarget,
    readingWindow,
  });

  const lastEntry = tailEntry;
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
  const specializedActivity = agentActivity;
  const hasSpecializedActivity = specializedActivity !== undefined;
  const showRunActivity =
    transcriptRunning &&
    !pendingPermission &&
    !askPending &&
    !approvalPending &&
    !assistantIsAnswering &&
    !activeToolGroup &&
    hasSpecializedActivity;
  // The same request-based clock covers quiet pre-token time and streamed work.
  // Never add a second WorkingIndicator beside the whole-turn header.
  const showPendingTurn = transcriptRunning && lastEntry?.kind !== "assistant-turn";
  // An empty streaming assistant row can be created before the first token.
  // It is not yet a visible process header, so keep the request clock in the
  // tail timing row until the row has real work to render. This keeps the timer
  // visible from send time instead of making it appear late with the first
  // answer fragment.
  const emptyAssistantTurn =
    lastEntry?.kind === "assistant-turn" &&
    !lastEntry.parts.some((part) =>
      part.kind === "activity" ||
      (part.kind === "message" &&
        (part.message.role === "user" ||
          Boolean(
            (part.message.content || "").trim() ||
              (part.message.thinking || "").trim() ||
              part.message.error,
          ))),
    );
  const showPendingTurnLabel = transcriptRunning &&
    (showPendingTurn || emptyAssistantTurn);
  // Same pre-stream slot as Working: once tools or an answer exist, activity
  // rows carry the live state so a Planning label does not sit orphaned above
  // the composer. The Composer mode chip keeps pulsing for the turn.
  const showPlanning =
    transcriptRunning &&
    planningState === "planning" &&
    !approvalPending &&
    !pendingPermission &&
    !askPending &&
    !activeToolGroup &&
    !assistantIsAnswering &&
    !hasSpecializedActivity;

  // Runtime feedback stays in ordinary transcript flow. It may add height
  // below the current reading position, but it must never reserve a permanent
  // tail slot that lifts existing messages and drops them again when the turn
  // settles.
  const runtimeStatusLane = transcriptRunning;

  /*
    The background menu answers the right-clicks no row claimed: the space below
    the last turn, a system row, a permission or outcome card. It reads the
    conversation rather than one message, so it is the only surface that can
    copy the whole thread.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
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
        onReturnToLatest: () => {
          onReturnToLatest?.();
          jumpToLatest();
        },
      }),
    });
  };

  return (
    <TranscriptSearchContext.Provider value={searchTarget}>
    <TurnProcessDisclosureContext.Provider key={sessionId} value={disclosuresRef.current.choices}>
    <TurnProcessTimingContext.Provider value={timingRef.current.timings}>
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
    <div
      className="thread-wrap"
      ref={wrapRef}
      data-transcript-settling={veilCovering ? "true" : undefined}
    >
      {/* The minimap measures row positions against a rendered scroller. A
        * hidden pane has none, so measuring there would cache junk offsets and
        * reuse them on reveal. It is out of flow and re-measures on mount, so
        * leaving it out while hidden costs nothing. It also waits for the
        * settle veil to lift: mounting it against still-moving rows would cache
        * offsets the settled layout no longer matches. */}
      {paneVisible && !veilCovering ? (
        <ConversationMinimap
          scrollRef={scrollRef}
          messages={minimapMessages}
          hasEarlier={hasEarlierHistory}
          loadingEarlier={loadingOlder}
          onRevealEarlier={revealEarlierHistory}
        />
      ) : null}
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
      >
        <div className="thread-content" ref={contentRef}>
          <div
            ref={historyBoundaryRef}
            className="transcript-history-loading"
            role="status"
            aria-live="polite"
            aria-hidden={!loadingOlder}
          >
            {loadingOlder ? t("chat.loadingEarlierMessages") : null}
          </div>
          {hydrationBounded ? (
            // One viewport of slack, not a per-entry estimate. The spacer exists
            // so the bounded commit can still scroll to its bottom; sizing it
            // from a guessed row height made the expansion correct that guess in
            // view, which is exactly the jitter this avoids.
            <div className="transcript-hydration-spacer" aria-hidden />
          ) : null}
          <TranscriptHistory entries={historyEntries} isRunning={transcriptRunning} />
          {!readingWindow && !transcriptRunning &&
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
          ) : null}
          {tailEntry ? (
            <TranscriptTail
              entry={tailEntry}
              isRunning={transcriptRunning}
              isActive={transcriptRunning && tailEntry.kind === "assistant-turn"}
            />
          ) : null}
          {tailAfterEntries.length > 0 ? (
            <TranscriptHistory entries={tailAfterEntries} isRunning={transcriptRunning} />
          ) : null}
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
          {pendingPermission ? (
            <PermissionCard
              key={pendingPermission.requestId}
              permission={pendingPermission}
              queued={queuedPermissions}
            />
          ) : null}
          {runtimeStatusLane ? (
            <div
              className="transcript-runtime-status"
              data-pending-turn={showPendingTurn ? "true" : undefined}
              data-timing-empty={!showPendingTurnLabel ? "true" : undefined}
              role="status"
              aria-live="polite"
            >
              <div
                className="transcript-runtime-timing"
                data-empty={!showPendingTurnLabel ? "true" : undefined}
                aria-hidden={!showPendingTurnLabel}
              >
                {showPendingTurnLabel ? (
                  <TurnProcessLabel timing={(request && timingRef.current.timings.get(request.id)) ||
                    { startedAt: request ? Date.parse(request.createdAt) : undefined }} status="running" />
                ) : null}
              </div>
              {showRunActivity && specializedActivity ? (
                <RunActivityIndicator activity={specializedActivity} />
              ) : showPlanning ? (
                <PlanningIndicator kind={planningKind} />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      {veilPhase !== "off" ? (
        // Positioned without a z-index on purpose: it paints above the scroller
        // in tree order and stays beneath the docked composer, so the user can
        // keep typing while the transcript settles.
        <div
          className="transcript-settle-veil"
          data-phase={veilPhase}
          role="status"
          aria-busy={veilCovering}
          aria-label={t("chat.loadingSession")}
        >
          <div className="transcript-settle-veil-band">
            {TRANSCRIPT_SKELETON_ROWS.map((row, rowIndex) => (
              <div
                key={rowIndex}
                className={`transcript-skeleton-row ${row.role}`}
                aria-hidden
              >
                {row.lines.map((width, lineIndex) => (
                  <span
                    key={lineIndex}
                    className="transcript-skeleton-line"
                    style={{ width }}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {navigationLoading ? (
        <div className="transcript-navigation-loading" role="status">{t("chat.loadingSession")}</div>
      ) : null}
      {(showJump || readingWindow) && !veilCovering ? (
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
  );
}
