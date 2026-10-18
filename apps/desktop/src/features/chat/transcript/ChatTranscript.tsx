import { memo, useRef, type MouseEvent as ReactMouseEvent } from "react";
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
import { TRANSCRIPT_SKELETON_ROWS } from "../../../lib/transcript-settle";
import {
  hasRenderableActivity,
  PlanningIndicator,
  RunActivityIndicator,
  runActivityLabel,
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
import {
  firstTurnRequest,
  projectRuntimeTurnTimings,
  projectTurnProcess,
  turnProcessStepCount,
  type RuntimeTurnTiming,
} from "../../../lib/turn-process";

function PersistentReconnectRow({ label }: { label: string }) {
  return (
    <div
      className="working-indicator run-activity-indicator transcript-runtime-reconnect"
      data-phase="reconnect-persisted"
      role="status"
      aria-live="polite"
    >
      <span className="working-indicator-phase-icon" aria-hidden="true">
        <IconWifi size={14} />
      </span>
      <span className="working-indicator-label">{label}</span>
    </div>
  );
}

function requestReconnectFingerprint(request: UiMessage): string {
  // The optimistic user row and its persisted copy can have different ids and
  // server timestamps. Their revision root/content is the stable identity we
  // can use while the runtime turn id is temporarily absent.
  const attachments = (request.attachments ?? [])
    .map((attachment) => `${attachment.kind}:${attachment.ref}`)
    .join("|");
  return [
    request.revisionRootId ?? "",
    request.command ?? "",
    request.content,
    attachments,
  ].join("\u001f");
}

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
  // Change marker: timing/reconnect persistence boundary. Keep the event
  // identity outside transient provider activity so the clock and reconnect
  // row remain in one logical turn while runtime snapshots are rebuilt.
  // Reconnect is a transcript event in its own right. Keep the last label in
  // a stable record instead of deriving it only from the transient activity
  // signal; the signal is cleared as soon as the provider resumes, while the
  // row must remain above the resumed body/tool output. It is cleared only at
  // the next user request, so a terminal status update cannot remove the row
  // and reparent the elapsed header.
  const reconnectRecordRef = useRef<{
    sessionId?: string;
    requestId?: string;
    requestCreatedAt?: string;
    requestFingerprint?: string;
    turnId?: string;
    label?: string;
    active: boolean;
  }>({ sessionId, active: false });
  if (reconnectRecordRef.current.sessionId !== sessionId) {
    reconnectRecordRef.current = { sessionId, active: false };
  }
  const reconnecting =
    agentActivity?.phase === "retrying" ||
    (agentActivity?.phase === "waiting-model" &&
      agentActivity.retryAttempt !== undefined);
  if (reconnectRecordRef.current.active && request) {
    const sameSubmittedRequest =
      reconnectRecordRef.current.requestCreatedAt !== undefined &&
      reconnectRecordRef.current.requestCreatedAt === request.createdAt;
    const sameRequestShape =
      reconnectRecordRef.current.requestFingerprint !== undefined &&
      reconnectRecordRef.current.requestFingerprint === requestReconnectFingerprint(request);
    const changedRuntimeTurn =
      reconnectRecordRef.current.turnId !== undefined &&
      runtimeTurnId !== undefined &&
      reconnectRecordRef.current.turnId !== runtimeTurnId;
    if (changedRuntimeTurn || (
      reconnectRecordRef.current.requestId !== undefined &&
      reconnectRecordRef.current.requestId !== request.id &&
      !sameSubmittedRequest &&
      !sameRequestShape
    )) {
      reconnectRecordRef.current = { sessionId, active: false };
    } else if (sameSubmittedRequest && reconnectRecordRef.current.requestId !== request.id) {
      // The optimistic user row is replaced by its persisted copy during the
      // same turn. Migrate the id without clearing the reconnect event.
      reconnectRecordRef.current.requestId = request.id;
    }
  }
  if (reconnecting && agentActivity) {
    reconnectRecordRef.current.active = true;
    // Runtime snapshots can briefly omit the request/turn identity while the
    // provider retry state is being reconciled. Never overwrite a durable
    // anchor with `undefined`; doing so lets the next snapshot treat the same
    // reconnect as a new turn and move the timing row again.
    if (request?.id !== undefined) {
      reconnectRecordRef.current.requestId = request.id;
    }
    if (request?.createdAt !== undefined) {
      reconnectRecordRef.current.requestCreatedAt = request.createdAt;
    }
    if (request) {
      reconnectRecordRef.current.requestFingerprint = requestReconnectFingerprint(request);
    }
    if (runtimeTurnId !== undefined) {
      reconnectRecordRef.current.turnId = runtimeTurnId;
    }
    // The retry runtime publishes several phases for one reconnect attempt
    // (retrying → waiting-model → resumed). Keep one visible transcript event
    // instead of replacing its text on every phase, which makes the row look
    // like it is being removed and reinserted even when its box is stable.
    if (!reconnectRecordRef.current.label) {
      reconnectRecordRef.current.label = runActivityLabel(
        agentActivity,
        t as (key: string, options?: Record<string, unknown>) => string,
      );
    }
  }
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
    !readingWindow &&
    (runtimeSignal || runtimeTurnLatchRef.current.active);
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
    // Keep the current assistant turn as the live tail while a reconnect
    // record is persisted. A transient provider-error entry may follow the
    // turn, but it must not re-parent the duration/phase lane underneath it.
    isRunning: transcriptRunning || reconnectRecordRef.current.active,
    pendingPermission,
    askPending,
    approvalPending,
    planningState,
    paneVisible,
    searchTarget,
    readingWindow,
  });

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
  const specializedActivity = agentActivity;
  const hasSpecializedActivity = specializedActivity !== undefined;
  const reconnectActivity = reconnecting;
  const showRunActivity =
    transcriptRunning &&
    !pendingPermission &&
    !askPending &&
    !approvalPending &&
    !assistantIsAnswering &&
    !activeToolGroup &&
    hasSpecializedActivity &&
    !reconnectActivity;
  // The same request-based clock covers quiet pre-token time and streamed work.
  // Never add a second WorkingIndicator beside the whole-turn header.
  const showPendingTurn = transcriptRunning && lastEntry?.kind !== "assistant-turn";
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

  // Before an assistant entry exists, runtime feedback owns the pre-stream
  // Change marker: the shared timing/reconnect lane is the pre-stream slot;
  // once an assistant turn exists, TurnProcess owns that slot in place.
  // slot. Once the entry exists, TurnProcess owns the same clock and phase
  // inside that turn, so settling never reparents the visible timing row.
  // A retry can publish an error/idle status for one commit before the next
  // provider attempt publishes its running status. The reconnect record is
  // the durable bridge for that gap; otherwise the whole lane is removed and
  // re-added, which is the source of the repeated scroll jump.
  const hasAssistantTail = tailEntry?.kind === "assistant-turn";
  // Once the assistant turn exists, its TurnProcess owns both the clock and
  // the runtime/reconnect row. The outer lane is only the pre-stream slot.
  const runtimeStatusLane =
    !readingWindow &&
    (transcriptRunning || reconnectRecordRef.current.active) &&
    !hasAssistantTail;
  const runtimeStatusBeforeError =
    runtimeStatusLane &&
    reconnectRecordRef.current.active &&
    tailEntry?.kind === "assistant-error";

  const runtimeReconnect = reconnectRecordRef.current.active &&
    reconnectRecordRef.current.label
    ? <PersistentReconnectRow label={reconnectRecordRef.current.label} />
    : null;
  // A retry is a durable transcript event and stays in the fixed runtime slot.
  // Other provider phases belong to the turn's collapsible process details;
  // keeping them out of the outer lane prevents recovery/compaction rows from
  // appearing beside the elapsed header and then shifting the answer when
  // that phase changes. Planning keeps its existing goal slot for now.
  const processRuntimePhase = showRunActivity && specializedActivity
    ? <RunActivityIndicator activity={specializedActivity} />
    : null;
  const runtimePhase = runtimeReconnect ?? processRuntimePhase ?? (
    showPlanning ? <PlanningIndicator kind={planningKind} /> : null
  );
  const runtimeStatusRow = runtimeStatusLane ? (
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
          status={transcriptRunning || reconnectRecordRef.current.active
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
  ) : null;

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
          !reconnectRecordRef.current.active &&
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
          {runtimeStatusBeforeError ? runtimeStatusRow : null}
          {tailEntry && tailEntry.kind !== "assistant-turn" ? (
            <TranscriptTail
              entry={tailEntry}
              isRunning={transcriptRunning}
              isActive={false}
            />
          ) : null}
          {!runtimeStatusBeforeError ? runtimeStatusRow : null}
          {tailEntry?.kind === "assistant-turn" ? (
            <TranscriptTail
              entry={tailEntry}
              isRunning={transcriptRunning}
              isActive={transcriptRunning && tailEntry.kind === "assistant-turn"}
              runtimePhase={runtimeReconnect}
              processPhase={processRuntimePhase}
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
  );
}
