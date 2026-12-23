import { startingQueuedUserMessageId } from "../../../../lib/queued-turn-presentation";
import {
  applyRememberedComposerDockHeight,
  isComposerDockHeightPublished,
  isComposerDockMounted,
  syncComposerDockHeightFromDom,
  waitForComposerDockHeight,
} from "../../../../lib/composer-dock-height";
import { animateSubmittedScroll, type SubmittedScrollMotion } from "../../../../lib/submitted-turn-scroll";
import { TranscriptEntryPreparation } from "../../../../lib/transcript-page-layout";
import { useColdTranscriptEntry } from "./useColdTranscriptEntry";
import { useTranscriptScrollDiagnostics } from "./useTranscriptScrollDiagnostics";
import type { ScrollDiagnosticSource } from "../../../../lib/transcript-scroll-diagnostics";
import { captureHistoryAnchor, restoreHistoryAnchor, type HistoryAnchor } from "../../../../lib/transcript-history-anchor";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ContextCompactionMark,
  PlanningState,
  UiMessage,
} from "@asterdesk/shared";
import type { PendingPermission } from "../../../../lib/pending-permissions";
import {
  buildTranscriptEntries,
  reuseTranscriptEntries,
  type TranscriptEntry,
} from "../../../../lib/assistant-turns";
import {
  TRANSCRIPT_VEIL_FADE_MS,
} from "../../../../lib/transcript-settle";
import {
  HISTORY_REVEAL_THRESHOLD_PX,
  holdTranscriptForLayout,
  type TranscriptFollowLayout,
  isHistoryRevealPosition,
  isRecentScrollGesture,
  isScrollGestureInput,
  reduceTranscriptScroll,
  SCROLL_OWNER_ATTRIBUTE,
  submittedTurnPlacement,
  transcriptFollowPhase,
  transcriptHasLayout,
  transcriptMeaningfulDistanceFromBottom,
  TRANSCRIPT_REPIN_DISTANCE_PX,
  TRANSCRIPT_JUMP_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX,
  type ScrollInputType,
} from "../../../../lib/transcript-scroll";
import { readScrollInputContext } from "../../../../lib/scroll-input";
import { useDisclosureAnchor } from "../../../../hooks/use-disclosure-anchor";
import type { TranscriptSearchTarget } from "../../../../lib/transcript-reading";
import { useTranscriptSearchFocus } from "../../../../hooks/use-transcript-search-focus";

import { useAppStore } from "../../../../stores/app-store";

type UseTranscriptScrollOptions = {
  sessionId: string | undefined;
  messages: UiMessage[];
  historyPageHead?: string;
  compactions?: ContextCompactionMark[];
  hasMoreBefore: boolean;
  onLoadOlder?: () => Promise<void>;
  sessionLoading: boolean;
  settleInitial: boolean;
  isRunning: boolean;
  pendingPermission?: PendingPermission;
  askPending: boolean;
  approvalPending: boolean;
  planningState?: PlanningState;
  paneVisible: boolean;
  searchTarget: TranscriptSearchTarget | null;
  readingWindow: boolean;
  /** IM-style conversations follow the bottom directly without the 80% submitted-turn runway. */
  disableSubmittedRunway?: boolean;
};

function meaningfulDistanceFromBottom(
  scroller: HTMLElement,
  content: HTMLElement | null,
): number {
  const style = content ? getComputedStyle(content) : null;
  const paddingBottom = style ? Number.parseFloat(style.paddingBottom) : 0;
  const runway = style ? Number.parseFloat(style.getPropertyValue("--submitted-turn-runway")) : 0;
  return transcriptMeaningfulDistanceFromBottom({
    // scrollHeight is floored at clientHeight; use the actual content edge.
    scrollHeight: content
      ? content.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + scroller.scrollTop
      : scroller.scrollHeight,
    paddingBottom,
    bottomInset: paddingBottom - (Number.isFinite(runway) ? Math.max(0, runway) : 0),
    scrollTop: scroller.scrollTop,
    clientHeight: scroller.clientHeight,
  });
}

/**
 * Run `place` once the composer published `sessionId`'s own dock height.
 *
 * The composer is the only writer of `--composer-dock-height`, and it writes
 * after restoring the destination session's draft and resizing that session's
 * editor. A pane's first or revealing layout runs before that, while the dock
 * still carries the departing session's height - a running session's dock is a
 * full row taller (queued prompts, stop control, changes summary). Placing or
 * releasing a submitted-turn runway against that reserve cannot be undone, so
 * the placement waits for the publication and every automatic placement stays
 * blocked through `pendingRef` until it arrives.
 *
 * Two escapes keep a pane from ever waiting forever: a dock that is not mounted
 * at all owns no height (an embedded transcript), and a frame later - once every
 * layout effect of the revealing commit has run - the committed dock is final
 * even when its session never publishes (a cold switch keeps the previous pane,
 * and the dock, on another session).
 */
function placeOnComposerDockHeight(
  session: string | undefined,
  pendingRef: { current: string | null },
  cancelRef: { current: (() => void) | null },
  place: () => void,
): void {
  const waitingFor = session ?? null;
  cancelRef.current?.();
  cancelRef.current = null;
  if (!waitingFor || isComposerDockHeightPublished(waitingFor) || !isComposerDockMounted()) {
    pendingRef.current = null;
    place();
    return;
  }
  pendingRef.current = waitingFor;
  let settled = false;
  let frame = 0;
  let unsubscribe = () => {};
  const cancel = () => {
    settled = true;
    unsubscribe();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (cancelRef.current === cancel) cancelRef.current = null;
    if (pendingRef.current === waitingFor) pendingRef.current = null;
  };
  const settle = () => {
    if (settled) return;
    settled = true;
    const stillWaiting = pendingRef.current === waitingFor;
    unsubscribe();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (cancelRef.current === cancel) cancelRef.current = null;
    if (pendingRef.current === waitingFor) pendingRef.current = null;
    // A hide or a newer reveal already took the placement over.
    if (stillWaiting) place();
  };
  cancelRef.current = cancel;
  unsubscribe = waitForComposerDockHeight(waitingFor, settle);
  frame = requestAnimationFrame(() => {
    if (settled) return;
    const sample = syncComposerDockHeightFromDom(waitingFor);
    // Only a dock that cannot be measured may consult the remembered hint.
    if (!sample.measured) applyRememberedComposerDockHeight(waitingFor);
    settle();
  });
}

export function useTranscriptScroll({
  sessionId,
  messages,
  historyPageHead = messages[0]?.id,
  compactions,
  hasMoreBefore,
  onLoadOlder,
  sessionLoading,
  settleInitial,
  isRunning,
  pendingPermission,
  askPending,
  approvalPending,
  planningState,
  paneVisible,
  searchTarget,
  readingWindow,
  disableSubmittedRunway = false,
}: UseTranscriptScrollOptions) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const historyBoundaryRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  // A layout clamp can look exactly like an upward scroll while a long edit
  // row grows. Keep that separate from a real reader gesture so a completed
  // turn can recover the latest viewport without stealing an intentional
  // history read.
  const userReleasedFollowRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  // Last offset sampled while the scroller had a real layout box. A hidden
  // pane's `content-visibility: hidden` box reports `scrollTop === 0`, so the
  // hide transition must restore this rather than the collapsed value.
  const lastLaidOutScrollTopRef = useRef(0);
  const lastScrollGestureAtRef = useRef(-Infinity);
  const startingQueuedUserId = startingQueuedUserMessageId(messages);
  const presentingTurn = isRunning || startingQueuedUserId !== undefined;
  // Only an unambiguous fresh first turn may acquire submission ownership on
  // mount. Completed/history/loading/search mounts retain their existing owner.
  const freshFirstUser = !hasMoreBefore && !sessionLoading && !settleInitial &&
    !readingWindow && !searchTarget && messages.length === 1 &&
    messages[0].role === "user" && !messages[0].steering && !messages[0].parentToolCallId
    ? messages[0].id : undefined;
  const mountedFirstUserRef = useRef(freshFirstUser);
  const queuedStartupRef = useRef({ sessionId,
    userId: freshFirstUser && paneVisible ? undefined : startingQueuedUserId, messages,
    acceptingSubmission: !sessionLoading && !readingWindow });
  const wasRunningRef = useRef(freshFirstUser && paneVisible ? false : presentingTurn);
  const submittedTurnRunwayRef = useRef(0);
  const submittedTurnAnchorOffsetRef = useRef<{ userId: string; top: number } | undefined>(undefined);
  const submittedTurnReadingPositionRef = useRef(false);
  const submittedTopSpaceRef = useRef<{ paddingTop: string; space: number; retained?: boolean } | null>(null);
  const submittedMotionRef = useRef<SubmittedScrollMotion | null>(null);
  const submittedMotionStartedRef = useRef(false);
  const submittedTurnActiveRef = useRef(false);
  const positionedSubmittedUserIdRef = useRef<string | undefined>(undefined);
  const followFrameRef = useRef(0);
  const prependHeightRef = useRef<number | null>(null);
  const entryCoveringRef = useRef((settleInitial || sessionLoading) && !readingWindow);
  const historyLoadRef = useRef<{ sessionId: string | undefined; firstId: string | undefined } | null>(null);
  const historyAnchorRef = useRef<HistoryAnchor | null>(null);
  const settledHistoryAnchorRef = useRef<HistoryAnchor | null>(null);
  const historyLastAttemptRef = useRef<{ firstId: string | undefined; at: number } | null>(null);
  const prependFirstIdRef = useRef<string | undefined>(undefined);
  // Shared by observer, queued frames and completion/retained-pane effects.
  // A dock-only resize holds position, not ownership of subsequent streaming.
  const followLayoutRef = useRef<TranscriptFollowLayout | null>(null);
  const layoutHeldRef = useRef(false);
  // The session whose composer dock height has not been published yet. While it
  // is set the pane is looking at the departing session's reserve, so no
  // automatic placement may run: a submitted-turn runway released here cannot be
  // restored. `dockWaitRef` is the matching unsubscribe for that wait.
  const dockHeightPendingRef = useRef<string | null>(null);
  const dockWaitRef = useRef<(() => void) | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showJump, setShowJump] = useState(false);

  const previousEntriesRef = useRef<TranscriptEntry[]>([]);
  const previousSessionIdRef = useRef(sessionId);

  const traceScroll = useTranscriptScrollDiagnostics({
    sessionId, visible: paneVisible, running: isRunning,
    scroller: scrollRef, content: contentRef, manual: userReleasedFollowRef,
    pinned: pinnedRef, reserve: submittedTurnActiveRef, runway: submittedTurnRunwayRef,
    dockPending: dockHeightPendingRef,
  });

  const automaticScrollRef = useRef<(behavior?: ScrollBehavior) => void>(() => {});
  // Every automatic caller, including retained-pane/settle effects, uses this
  // stable entry. The current render supplies the same three-phase decision.
  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto", source: ScrollDiagnosticSource = "automatic") => {
    traceScroll(source, () => automaticScrollRef.current(behavior));
  }, [traceScroll]);
  const bottomMotionRef = useRef<SubmittedScrollMotion | null>(null);
  const cancelBottomMotion = useCallback(() => {
    bottomMotionRef.current?.cancel();
    bottomMotionRef.current = null;
  }, []);
  useLayoutEffect(() => () => cancelBottomMotion(), [sessionId, paneVisible, readingWindow, cancelBottomMotion]);

  const writeBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el || !transcriptHasLayout(el)) return;
    const topSpace = submittedTopSpaceRef.current;
    // Handoff at scrollTop=0 still needs its first-turn top geometry. Retire it
    // only once real overflow can absorb the removal in this same bottom write.
    // Do not change coordinates beneath an in-flight explicit jump animation.
    if (contentRef.current && topSpace?.retained && !bottomMotionRef.current && behavior !== "smooth" &&
        el.scrollHeight - el.clientHeight >= topSpace.space) {
      contentRef.current.style.paddingTop = topSpace.paddingTop;
      submittedTopSpaceRef.current = null;
    }
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    // An explicit jump owns its animation. Stream/dock/layout reconciliation
    // updates its destination instead of aborting it with a native auto scroll.
    if (bottomMotionRef.current) {
      bottomMotionRef.current.updateTarget(targetTop);
      return;
    }
    const write = (top: number) => {
      el.scrollTo({ top, behavior: "auto" });
      // Record actual fractional-DPI positions, including every animation frame.
      lastScrollTopRef.current = el.scrollTop;
      lastLaidOutScrollTopRef.current = el.scrollTop;
    };
    if (behavior !== "smooth") {
      write(targetTop);
      return;
    }
    let completed = false;
    const motion = animateSubmittedScroll({
      preset: "jump",
      from: el.scrollTop,
      to: targetTop,
      write,
      reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      complete: () => {
        completed = true;
        bottomMotionRef.current = null;
      },
    });
    // Reduced motion and an already-reached target complete synchronously.
    if (!completed) bottomMotionRef.current = motion;
  }, [hasMoreBefore]);

  const cancelSubmittedMotion = useCallback(() => {
    submittedMotionRef.current?.cancel();
    submittedMotionRef.current = null;
  }, []);
  useLayoutEffect(() => () => cancelSubmittedMotion(), [sessionId, paneVisible, cancelSubmittedMotion]);

  const clearSubmittedTurnRunway = useCallback((retainTopSpace = false) => {
    cancelSubmittedMotion();
    submittedTurnActiveRef.current = false;
    submittedTurnRunwayRef.current = 0;
    submittedTurnAnchorOffsetRef.current = undefined;
    submittedTurnReadingPositionRef.current = false;
    contentRef.current?.style.removeProperty("--submitted-turn-runway");
    if (retainTopSpace && submittedTopSpaceRef.current) submittedTopSpaceRef.current.retained = true;
    if (contentRef.current && submittedTopSpaceRef.current && !submittedTopSpaceRef.current.retained) {
      contentRef.current.style.paddingTop = submittedTopSpaceRef.current.paddingTop;
      submittedTopSpaceRef.current = null;
    }
  }, [cancelSubmittedMotion]);

  // A visible tail with space below it is not a request to jump to the bottom.
  // Adopt the reader's current viewport as the new answer-canvas anchor.
  const retainSubmittedReadingPosition = useCallback(() => {
    if (disableSubmittedRunway) return false;
    const el = scrollRef.current;
    const content = contentRef.current;
    const anchor = submittedTurnAnchorOffsetRef.current;
    if (readingWindow || !el || !content || !anchor || submittedTurnRunwayRef.current <= 0) return false;
    const viewportTop = el.getBoundingClientRect().top;
    const tailDistance = content.getBoundingClientRect().bottom - viewportTop
      - submittedTurnRunwayRef.current - el.clientHeight;
    if (tailDistance > TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX) return false;
    const row = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.userId)}"]`);
    if (!row) return false;
    submittedTurnAnchorOffsetRef.current = { userId: anchor.userId, top: row.getBoundingClientRect().top - viewportTop };
    submittedTurnReadingPositionRef.current = true;
    submittedMotionStartedRef.current = true;
    submittedTurnActiveRef.current = true;
    userReleasedFollowRef.current = false;
    pinnedRef.current = false;
    setShowJump(false);
    return true;
  }, [disableSubmittedRunway, readingWindow]);

  // Codex leaves room for the answer below a newly submitted prompt. Keep the
  // prompt near the top of the reading window while the reserve is available;
  // once the real transcript consumes that reserve, hand control to the normal
  // bottom-follow path so streamed output stays above the composer.
  const positionSubmittedTurn = useCallback(() => {
    if (disableSubmittedRunway || !paneVisible || userReleasedFollowRef.current || !submittedTurnActiveRef.current) return false;
    const scroller = scrollRef.current;
    const content = contentRef.current;
    // A steering prompt deliberately does not become the anchor. Re-anchoring
    // mid-stream jumped the viewport down to the guidance row and rebuilt the
    // 80% canvas under it; the guidance row already renders inline at its own
    // chronological position, so it enters view through the normal reserve
    // hand-off instead.
    const latestUser = [...messages]
      .reverse()
      .find((message) => message.role === "user" && !message.steering && !message.parentToolCallId);
    if (!scroller || !content || !latestUser || !transcriptHasLayout(scroller)) {
      return false;
    }
    const row = content.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(latestUser.id)}"]`,
    );
    if (!row) return false;
    // With no earlier rows, scrollTop cannot become negative to reach the 20%
    // band. Reserve only that missing top space for this submission.
    if (submittedTopSpaceRef.current) content.style.paddingTop = submittedTopSpaceRef.current.paddingTop;
    const topInset = Number.parseFloat(getComputedStyle(content).paddingTop) || 0;
    const bottomInset = Math.max(0, (Number.parseFloat(getComputedStyle(content).paddingBottom) || 0) - submittedTurnRunwayRef.current);
    const scrollerRect = scroller.getBoundingClientRect();
    let rowTop = row.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop;
    // Compare in viewport space: `rowTop` above is content-space, so it cannot
    // be compared against another element's viewport rectangle once scrolled.
    const rowViewportTop = row.getBoundingClientRect().top;
    const anchorOffset = submittedTurnAnchorOffsetRef.current?.userId === latestUser.id
      ? submittedTurnAnchorOffsetRef.current.top : undefined;
    // Nothing above the prompt means there is no earlier row to keep in view.
    // Fabricating the 20% reading band there only pushes a brand-new
    // conversation's first message down under empty space, so anchor that
    // prompt at the natural top and let the viewport itself be its answer
    // canvas. A transcript that already shows earlier rows keeps the band.
    //
    // Measure rows, not pixels: the scroll container always carries a
    // `.transcript-history-loading` placeholder (26px) above the first row, so
    // a `rowTop > paddingTop` test is true even when the prompt is genuinely
    // the first thing in the conversation and the band would be fabricated.
    const hasEarlierContent = Array.from(
      content.querySelectorAll<HTMLElement>(":scope > [data-message-id]"),
    ).some(node => node !== row && node.getBoundingClientRect().top < rowViewportTop - 0.5);
    const desiredOffset = anchorOffset ?? topInset + Math.max(0, scroller.clientHeight - bottomInset - topInset) * 0.2;
    const topSpace = hasEarlierContent ? Math.max(0, desiredOffset - rowTop) : 0;
    if (topSpace > 0) {
      submittedTopSpaceRef.current = { paddingTop: content.style.paddingTop, space: topSpace };
      content.style.paddingTop = `${topInset + topSpace}px`;
      rowTop += topSpace;
    } else submittedTopSpaceRef.current = null;
    const { runway, targetTop } = submittedTurnPlacement({
      rowTop,
      topInset,
      // scrollHeight is floored at clientHeight even when the body is shorter.
      // Measure the content box so that short turns retain their answer runway.
      scrollHeight: content.getBoundingClientRect().height,
      clientHeight: scroller.clientHeight,
      currentRunway: submittedTurnRunwayRef.current,
      anchorTop: submittedTurnAnchorOffsetRef.current?.userId === latestUser.id
        ? rowTop - submittedTurnAnchorOffsetRef.current.top
        : undefined,
      readingPosition: submittedTurnReadingPositionRef.current,
      bottomInset: Math.max(0, (Number.parseFloat(getComputedStyle(content).paddingBottom) || 0) - submittedTurnRunwayRef.current),
    });
    submittedTurnAnchorOffsetRef.current = { userId: latestUser.id, top: rowTop - targetTop };
    submittedTurnRunwayRef.current = runway;
    if (runway === 0 && !submittedMotionRef.current) {
      // The answer has reached the viewport/composer boundary. Remove the
      // temporary reserve and let the established bottom-follow logic own the
      // stream from this point onward.
      clearSubmittedTurnRunway(true);
      pinnedRef.current = true;
      userReleasedFollowRef.current = false;
      setShowJump(false);
      void scroller.scrollHeight;
      scrollToBottom();
      return true;
    }
    content.style.setProperty("--submitted-turn-runway", `${runway}px`);
    // Flush the new tail reserve before scrolling; otherwise the browser clamps
    // the target to the old bottom and the prompt remains beside the composer.
    void scroller.scrollHeight;
    const write = (top: number) => {
      if (!paneVisible || userReleasedFollowRef.current || !submittedTurnActiveRef.current) return;
      scroller.scrollTo({ top, behavior: "auto" });
      lastScrollTopRef.current = scroller.scrollTop;
      lastLaidOutScrollTopRef.current = scroller.scrollTop;
    };
    if (submittedMotionRef.current) {
      submittedMotionRef.current.updateTarget(targetTop);
    } else if (!submittedMotionStartedRef.current) {
      submittedMotionStartedRef.current = true;
      let finished = false;
      const motion = animateSubmittedScroll({
        from: scroller.scrollTop,
        to: targetTop,
        write,
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        complete: () => {
          finished = true;
          submittedMotionRef.current = null;
          if (submittedTurnActiveRef.current && submittedTurnRunwayRef.current === 0) {
            clearSubmittedTurnRunway(true);
            pinnedRef.current = true;
            userReleasedFollowRef.current = false;
            scrollToBottom();
          }
        },
      });
      if (!finished) submittedMotionRef.current = motion;
    } else {
      write(targetTop);
    }
    return true;
  }, [clearSubmittedTurnRunway, disableSubmittedRunway, messages, paneVisible, scrollToBottom]);

  const cancelFollowScroll = useCallback(() => {
    cancelAnimationFrame(followFrameRef.current);
    followFrameRef.current = 0;
  }, []);

  // The jump affordance is only meaningful when transcript content is hidden
  // below the viewport. Composer padding is intentionally excluded by
  // `meaningfulDistanceFromBottom`, so a short turn with a large blank rail
  // below it does not surface an arrow just because follow mode was released.
  const refreshJumpVisibility = useCallback(() => {
    const el = scrollRef.current;
    setShowJump(
      Boolean(
        el &&
          meaningfulDistanceFromBottom(el, contentRef.current) >
            TRANSCRIPT_JUMP_THRESHOLD_PX,
      ),
    );
  }, []);

  // A manual disclosure (a tool, thinking or activity title; #324) hands this
  // scroller the very title it was toggled from, before the expansion state
  // changes. Follow mode is left first — re-bottoming the expansion is exactly
  // what dragged the clicked title out of view — and the held position is
  // restored from the observer below for every frame of the height transition.
  // Remember what the first toggle interrupted. Further toggles move the
  // held title, but a reader already in history has nothing to resume.
  const disclosureResumeRef = useRef<"follow" | "reserve" | null>(null);
  const enterDisclosureReading = useCallback(() => {
    if (!userReleasedFollowRef.current) {
      disclosureResumeRef.current = submittedTurnActiveRef.current ? "reserve" : "follow";
    }
    cancelBottomMotion();
    cancelFollowScroll();
    cancelSubmittedMotion();
    submittedTurnActiveRef.current = false;
    pinnedRef.current = false;
    userReleasedFollowRef.current = true;
    refreshJumpVisibility();
  }, [cancelBottomMotion, cancelFollowScroll, cancelSubmittedMotion, refreshJumpVisibility]);
  const recordScrollPosition = useCallback((top: number) => {
    lastScrollTopRef.current = top;
    lastLaidOutScrollTopRef.current = top;
  }, []);
  const {
    notifier: disclosureAnchorNotifier,
    restore: restoreDisclosureAnchor,
    release: releaseTitle,
    isHeld: isDisclosureAnchorHeld,
  } = useDisclosureAnchor(
    scrollRef,
    enterDisclosureReading,
    recordScrollPosition,
  );
  const releaseDisclosureAnchor = useCallback(() => {
    disclosureResumeRef.current = null;
    releaseTitle();
  }, [releaseTitle]);

  // A user scroll-up gesture always emits input before its scroll events;
  // programmatic follow scrolling and layout clamps (composer collapse on
  // send, indicator mount/unmount) never do. Track the last real input so
  // `handleScroll` can tell the two apart and never let a clamp between a
  // follow `scrollTo` and its native event release follow mode. Only input
  // that can move *this* scroller counts: a press on a row control is an
  // ordinary click, a field owns its own keys, and a gesture a nested dock
  // consumes belongs to that dock.
  const markScrollGesture = useCallback(
    (event: Event) => {
      const input = readScrollInputContext(
        event,
        scrollRef.current,
        contentRef.current,
      );
      if (!isScrollGestureInput(event.type as ScrollInputType, input)) return;
      cancelBottomMotion();
      lastScrollGestureAtRef.current = performance.now();
      const towardBottom = (event.type === "wheel" && (event as WheelEvent).deltaY > 0) ||
        (event.type === "keydown" && !(event as KeyboardEvent).shiftKey && ["ArrowDown", "PageDown", "End", " "].includes(input.key ?? ""));
      // Keep whatever answer space the reader leaves visible. Even a wheel at
      // the physical end (no scroll event) must not delete the remaining canvas.
      if (retainSubmittedReadingPosition()) {
        cancelFollowScroll();
        cancelSubmittedMotion();
        releaseDisclosureAnchor();
        settledHistoryAnchorRef.current = null;
        followLayoutRef.current = null;
        layoutHeldRef.current = false;
        return;
      }
      // A downward gesture cannot relinquish an existing bottom-follow owner.
      // Stream growth may have moved the physical end before the queued follow
      // frame; waiting for a native scroll to repin loses that owner in the gap.
      if (towardBottom && pinnedRef.current && !submittedTurnActiveRef.current) return;
      cancelFollowScroll();
      cancelSubmittedMotion();
      submittedTurnActiveRef.current = false;
      pinnedRef.current = false;
      userReleasedFollowRef.current = true;
      refreshJumpVisibility();
      // Real input takes the viewport back from a held disclosure position.
      releaseDisclosureAnchor();
      settledHistoryAnchorRef.current = null;
    },
    [cancelBottomMotion, releaseDisclosureAnchor, cancelFollowScroll, cancelSubmittedMotion, refreshJumpVisibility, retainSubmittedReadingPosition],
  );

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    el.addEventListener("wheel", markScrollGesture, { passive: true });
    el.addEventListener("touchstart", markScrollGesture, { passive: true });
    el.addEventListener("touchmove", markScrollGesture, { passive: true });
    el.addEventListener("pointerdown", markScrollGesture, { passive: true });
    el.addEventListener("keydown", markScrollGesture, { passive: true });
    return () => {
      el.removeEventListener("wheel", markScrollGesture);
      el.removeEventListener("touchstart", markScrollGesture);
      el.removeEventListener("touchmove", markScrollGesture);
      el.removeEventListener("pointerdown", markScrollGesture);
      el.removeEventListener("keydown", markScrollGesture);
    };
  }, [markScrollGesture]);


  automaticScrollRef.current = (behavior = "auto") => {
    // While this session's dock height is unpublished every measurement is the
    // departing session's reserve: positioning here would release a submitted
    // runway that cannot be recreated. The wait in `placeOnComposerDockHeight`
    // places the pane as soon as the composer publishes.
    if (
      !paneVisible ||
      readingWindow ||
      dockHeightPendingRef.current !== null ||
      !scrollRef.current ||
      !transcriptHasLayout(scrollRef.current)
    ) return;
    const phase = transcriptFollowPhase({
      manual: userReleasedFollowRef.current,
      reserve: submittedTurnActiveRef.current,
      pinned: pinnedRef.current,
    });
    const content = contentRef.current;
    if (content) {
      const padding = Number.parseFloat(getComputedStyle(content).paddingBottom) || 0;
      const current = {
        bodyHeight: content.getBoundingClientRect().height - padding,
        bottomInset: Math.max(0, padding - submittedTurnRunwayRef.current),
        clientHeight: scrollRef.current.clientHeight,
        clientWidth: scrollRef.current.clientWidth,
      };
      // A completed turn can collapse thousands of pixels without any reader
      // input. Bottom-follow owns that shrink as well as streaming growth;
      // waiting for history to grow again would strand the old tail position.
      // Manual disclosure anchors and submitted-turn reserve retain their own
      // placement rules above/below this branch.
      layoutHeldRef.current = phase === "follow" ? false :
        holdTranscriptForLayout(followLayoutRef.current, current, layoutHeldRef.current);
      followLayoutRef.current = current;
    }
    if (restoreDisclosureAnchor()) return;
    if (phase === "manual") return;
    if (phase === "reserve") {
      // Reflow of earlier messages must shrink obsolete reserve even during a
      // dock hold. The anchor is relative to the message, not old scrollTop.
      layoutHeldRef.current = false;
      // Missing/late user DOM is not permission to fall through to bottom.
      positionSubmittedTurn();
      return;
    }
    if (layoutHeldRef.current) return;
    writeBottom(behavior);
  };

  useLayoutEffect(() => {
    const reconcileDock = () => {
      // The owner checks visibility, search windows, disclosures and manual reads.
      followLayoutRef.current = null;
      layoutHeldRef.current = false;
      scrollToBottom("auto", "composer-layout");
    };
    window.addEventListener("asterdesk:composer-layout", reconcileDock);
    return () => window.removeEventListener("asterdesk:composer-layout", reconcileDock);
  }, [scrollToBottom]);

  // A pane's first layout runs before the composer publishes this session's dock
  // height (the composer's own layout effect runs after this one), so it would
  // otherwise measure the departing session's dock - a running session's is one
  // full row taller - and reserve the wrong box for the tail. Register the wait
  // ahead of the activation effect below: its trailing settle is then either
  // already this session's value or blocked until the publication arrives in
  // this same commit. A pane that mounts hidden has no layout to settle yet, and
  // measuring the dock here would describe whichever session owns it, so it
  // waits for its own reveal instead. A mount-time read: activation happens once
  // per pane, and a pane belongs to one session.
  const mountVisibleRef = useRef(paneVisible);
  useLayoutEffect(() => {
    if (mountVisibleRef.current) {
      placeOnComposerDockHeight(sessionId, dockHeightPendingRef, dockWaitRef, scrollToBottom);
    }
  }, [sessionId, scrollToBottom]);

  // This instance belongs to one session for its whole lifetime (ADR 0137), so
  // "activation" is its own first layout: settle at the newest turn before the
  // first paint, with no cross-session state to unwind. The settle above makes
  // this either the published dock's tail or a no-op until that publication.
  useLayoutEffect(() => {
    releaseDisclosureAnchor();
    settledHistoryAnchorRef.current = null;
    cancelFollowScroll();
    pinnedRef.current = true;
    setShowJump(false);
    scrollToBottom("auto", "activation");
  }, [cancelFollowScroll, releaseDisclosureAnchor, scrollToBottom]);

  // Revisits restore this pane's own position. A hidden scroller can be clamped
  // while its content grows off screen, so the offset is captured on the way out
  // and reapplied during the layout phase that reveals the pane: a pane the user
  // had scrolled up in returns to that offset, a pinned one returns to the
  // bottom, and neither shows an intermediate frame.
  const retainedScrollTopRef = useRef<number | null>(null);
  const wasPaneVisibleRef = useRef(paneVisible);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const becameHidden = wasPaneVisibleRef.current && !paneVisible;
    const becameVisible = !wasPaneVisibleRef.current && paneVisible;
    // The transition is only consumed once there is a scroller to read or
    // position. Committing it before this guard would swallow the edge and lose
    // the offset a pane hidden before its scroller existed should return to.
    if (!el) return;
    wasPaneVisibleRef.current = paneVisible;
    if (becameHidden) {
      // Real scrolling, search and new turns cancel the saved owner. Only
      // a pause caused by the disclosure itself ends on navigation.
      const resume = disclosureResumeRef.current;
      releaseDisclosureAnchor();
      if (resume && !readingWindow) {
        userReleasedFollowRef.current = false;
        pinnedRef.current = resume === "follow";
        submittedTurnActiveRef.current = resume === "reserve";
        setShowJump(false);
      }
      settledHistoryAnchorRef.current = null;
      cancelFollowScroll();
      // A wait started before the hide must not place the transcript against a
      // collapsed box when the composer publishes, and a hidden pane may not
      // release the submitted runway either.
      dockWaitRef.current?.();
      dockWaitRef.current = null;
      dockHeightPendingRef.current = null;
      // Do not read `el.scrollTop` here: the hide CSS has already skipped
      // rendering, so the box reports 0. Restore the last laid-out offset.
      retainedScrollTopRef.current = lastLaidOutScrollTopRef.current;
      return;
    }
    if (!becameVisible) return;
    followLayoutRef.current = null;
    layoutHeldRef.current = false;
    // The dock is committed but still carries the departing session's height,
    // and the composer publishes this session's value from its own layout
    // effect, which runs after this one. Position only from that publication: a
    // running session's dock is taller (stop control, queued prompts, changes
    // summary), and a runway released against the shorter reserve cannot be
    // restored.
    placeOnComposerDockHeight(sessionId, dockHeightPendingRef, dockWaitRef, () => traceScroll("revisit", () => {
      if (presentingTurn && submittedTurnActiveRef.current && !userReleasedFollowRef.current) {
        // A running turn keeps its reading owner across pane switches. Measure
        // the revealed layout: only real content exhausting the remaining runway
        // may hand off to bottom follow. Hide cleanup already cancelled motion;
        // revisiting is reconciliation, never another sending animation.
        submittedMotionStartedRef.current = true;
        positionSubmittedTurn();
        return;
      }
      if (!userReleasedFollowRef.current && (pinnedRef.current || submittedTurnActiveRef.current)) {
        // Completed turns retain the legacy revisit-to-tail behavior.
        clearSubmittedTurnRunway();
        pinnedRef.current = true;
        scrollToBottom();
        return;
      }
      const retained = retainedScrollTopRef.current;
      if (retained === null) return;
      el.scrollTop = retained;
      lastScrollTopRef.current = retained;
      lastLaidOutScrollTopRef.current = retained;
    }));
  }, [cancelFollowScroll, clearSubmittedTurnRunway, paneVisible, presentingTurn, positionSubmittedTurn, readingWindow, releaseDisclosureAnchor, scrollToBottom, traceScroll]);

  // A revealed pane can first see the previous composer's height. Publish
  // and layout settle over the next two frames; this is a reveal-only repair,
  // not permission for subsequent dock-only changes to push the transcript.
  useLayoutEffect(() => {
    if (!paneVisible) return;
    let frame = 0;
    let remaining = 2;
    const reconcile = () => {
      if (!paneVisibleRef.current || userReleasedFollowRef.current) return;
      followLayoutRef.current = null;
      layoutHeldRef.current = false;
      scrollToBottom("auto", "reveal-frame");
      if (--remaining > 0) frame = requestAnimationFrame(reconcile);
    };
    frame = requestAnimationFrame(reconcile);
    return () => cancelAnimationFrame(frame);
  }, [paneVisible, scrollToBottom]);

  // A hidden pane must not chase its stream: its scroller has no visible
  // viewport, and the measurements a follow scroll depends on are unreliable
  // while it is out of view. It re-anchors when it is revealed instead.
  const paneVisibleRef = useRef(paneVisible);
  paneVisibleRef.current = paneVisible;
  // ResizeObserver runs before paint; rAF and retained-pane callers use the
  // same owner, including a reserve after a short answer has completed.
  const followScrollNow = useCallback((source: ScrollDiagnosticSource = "follow") => {
    cancelFollowScroll();
    scrollToBottom("auto", source);
  }, [cancelFollowScroll, scrollToBottom]);

  const scheduleFollowScroll = useCallback(() => {
    if (!paneVisibleRef.current || followFrameRef.current !== 0) return;
    if (isDisclosureAnchorHeld()) return;
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = 0;
      followScrollNow("follow-frame");
    });
  }, [isDisclosureAnchorHeld, followScrollNow]);

  useEffect(() => cancelFollowScroll, [cancelFollowScroll]);

  const loadOlder = useCallback((preparingEntry = false) => {
    const el = scrollRef.current;
    if (!paneVisibleRef.current) return;
    if (entryCoveringRef.current && !preparingEntry) return;
    if (submittedTurnActiveRef.current && !userReleasedFollowRef.current) return;
    if (sessionLoading || !el || !hasMoreBefore || historyLoadRef.current || !onLoadOlder) return;
    const firstId = historyPageHead;
    const lastAttempt = historyLastAttemptRef.current;
    if (lastAttempt && lastAttempt.firstId === firstId && Date.now() - lastAttempt.at < 1000) return;
    historyLastAttemptRef.current = { firstId, at: Date.now() };
    const request = { sessionId, firstId };
    historyLoadRef.current = request; // synchronous: wheel and observer share one request
    prependFirstIdRef.current = request.firstId;
    historyAnchorRef.current = captureHistoryAnchor(el);
    prependHeightRef.current = el.scrollHeight;
    setLoadingOlder(true);
    void Promise.resolve().then(onLoadOlder).catch(() => {
      // The reading runtime reports load errors without replacing visible rows.
    }).finally(() => {
      if (historyLoadRef.current !== request) return;
      historyLoadRef.current = null;
      setLoadingOlder(false);
    });
  }, [sessionId, sessionLoading, hasMoreBefore, onLoadOlder, historyPageHead]);

  const reachTop = useCallback(() => {
    loadOlder();
  }, [loadOlder]);

  useLayoutEffect(() => {
    // Tail streaming must not consume the anchor intended for a prepend.
    if (historyPageHead === prependFirstIdRef.current) return;
    const previousHeight = prependHeightRef.current;
    if (previousHeight === null) return;
    const el = scrollRef.current;
    prependHeightRef.current = null;
    if (!el) return;
    // A page requested before submission may commit after the new turn owns
    // the viewport. Never restore that request's stale reading position first.
    // Reconcile the current prompt before paint, without replaying its motion.
    if (submittedTurnActiveRef.current && !userReleasedFollowRef.current) {
      settledHistoryAnchorRef.current = null;
      cancelSubmittedMotion();
      positionSubmittedTurn();
    } else if (pinnedRef.current && !userReleasedFollowRef.current) {
      settledHistoryAnchorRef.current = null;
      scrollToBottom();
    } else {
      const restored = historyAnchorRef.current && restoreHistoryAnchor(el, historyAnchorRef.current);
      settledHistoryAnchorRef.current = restored ? historyAnchorRef.current : null;
      if (!restored) el.scrollTop += Math.max(0, el.scrollHeight - previousHeight);
    }
    historyAnchorRef.current = null;
    lastScrollTopRef.current = el.scrollTop;
    if (transcriptHasLayout(el)) lastLaidOutScrollTopRef.current = el.scrollTop;
  }, [messages, historyPageHead, scrollToBottom, cancelSubmittedMotion, positionSubmittedTurn]);




  // Follow the stream only while the user is pinned to the bottom; a manual
  // scroll up pauses following and surfaces the jump-to-latest pill.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !paneVisibleRef.current || !transcriptHasLayout(el)) return;
    // Retain every laid-out reading position without changing the direction baseline.
    lastLaidOutScrollTopRef.current = el.scrollTop;
    const meaningfulDistance = meaningfulDistanceFromBottom(el, contentRef.current);
    const shouldShowJump = meaningfulDistance > TRANSCRIPT_JUMP_THRESHOLD_PX;
    // A real gesture is never stale noise: the reader's own input took the
    // scroller to the near-top band, and this event is the last one that
    // position produces. Suppressing history continuation here would strand an
    // overflowing transcript at the top until some other scroll event or the
    // minimap control arrived (D269). Only an offset this event did not produce
    // — a collapsed box, or a pinned scroller still about to be restored to the
    // bottom — is read as "not at the top".
    const gesturing = isRecentScrollGesture(
      performance.now(),
      lastScrollGestureAtRef.current,
    );
    if (gesturing && submittedTurnRunwayRef.current > 0 && el.scrollTop !== lastScrollTopRef.current) {
      if (retainSubmittedReadingPosition()) {
        lastScrollTopRef.current = el.scrollTop;
        scheduleFollowScroll();
        return;
      }
      // The reader moved far enough into history that the live tail is offscreen.
      submittedTurnActiveRef.current = false;
      userReleasedFollowRef.current = true;
      pinnedRef.current = false;
    }
    if (gesturing && userReleasedFollowRef.current && historyLoadRef.current &&
        historyLoadRef.current.firstId === historyPageHead) {
      // Only reader movement may replace the pending anchor. Browser clamping
      // and automatic positioning during a prepend are not new reading intent.
      historyAnchorRef.current = captureHistoryAnchor(el);
    }
    // A reserve creates an artificial bottom. Programmatic positioning must not
    // repin to it, enqueue bottom-follow or trigger historical pagination.
    if (submittedTurnActiveRef.current && !userReleasedFollowRef.current) {
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    if (
      paneVisibleRef.current &&
      isHistoryRevealPosition(el, pinnedRef.current && !gesturing)
    ) {
      reachTop();
    }
    if (readingWindow) {
      pinnedRef.current = false;
      userReleasedFollowRef.current = true;
      lastScrollTopRef.current = el.scrollTop;
      setShowJump(shouldShowJump);
      return;
    }
    if (userReleasedFollowRef.current) {
      // Reading older history stops reserve positioning but leaves its padding
      // in place to avoid a clamp. Repinning at the real tail removes that
      // residual padding; negative distance still represents visible blank space.
      // Exclude abandoned answer runway, but preserve dock/composer clearance,
      // and never repin an upward step just because it is within the end band.
      const realBottomDistance = el.scrollHeight - submittedTurnRunwayRef.current - el.scrollTop - el.clientHeight;
      const atRealBottom = realBottomDistance <= TRANSCRIPT_REPIN_DISTANCE_PX &&
        (submittedTurnRunwayRef.current === 0 || realBottomDistance >= -TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX);
      // Animation and native scroll anchoring can emit scroll events while the
      // clicked disclosure still owns the reader's position near the tail.
      if (atRealBottom && el.scrollTop >= lastScrollTopRef.current && !isDisclosureAnchorHeld()) {
        releaseDisclosureAnchor();
        settledHistoryAnchorRef.current = null;
        clearSubmittedTurnRunway();
        userReleasedFollowRef.current = false;
        pinnedRef.current = true;
        followLayoutRef.current = null;
        layoutHeldRef.current = false;
        scrollToBottom();
        recordScrollPosition(el.scrollTop);
        setShowJump(false);
        return;
      }
      pinnedRef.current = false;
      userReleasedFollowRef.current = true;
      lastScrollTopRef.current = el.scrollTop;
      setShowJump(shouldShowJump);
      return;
    }
    const wasPinned = pinnedRef.current;
    // Only a real gesture (wheel / trackpad / touch / scrollbar / keyboard,
    // on this scroller) releases follow. When the composer collapses or an
    // indicator row unmounts right after send, the browser clamps scrollTop
    // and emits a scroll event that looks like an upward gesture; without
    // this guard it would cancel follow and leave the transcript stuck above
    // the new turn. The tolerance is slack for the fractions a fractional
    // device pixel ratio leaves behind on programmatic corrections; anything a
    // gesture produced is compared exactly, so a one-pixel scroll still
    // unpins.
    // `gesturing` was read above, before the history-reveal question: a real
    // gesture is what makes a near-top offset the reader's own position.
    const transition = reduceTranscriptScroll({
      previousScrollTop: lastScrollTopRef.current,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      wasPinned,
      tolerancePx: gesturing ? 0 : TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX,
    });
    lastScrollTopRef.current = el.scrollTop;
    if (transition.releasedFollow) cancelFollowScroll();
    if (gesturing && transition.releasedFollow) {
      pinnedRef.current = false;
      userReleasedFollowRef.current = true;
      submittedTurnActiveRef.current = false;
      setShowJump(shouldShowJump);
    } else if (transition.releasedFollow) {
      // Programmatic / layout noise: re-baseline the observed position and
      // keep the follow state unchanged instead of treating it as a user
      // gesture. A pinned transcript re-asserts the bottom; an unpinned one
      // stays unpinned.
      pinnedRef.current = wasPinned;
      setShowJump(!wasPinned && shouldShowJump);
      scheduleFollowScroll();
    } else {
      pinnedRef.current = transition.pinned;
      if (gesturing && transition.pinned) {
        userReleasedFollowRef.current = false;
        if (submittedTurnRunwayRef.current > 0) {
          clearSubmittedTurnRunway();
          scrollToBottom();
        }
      }
      setShowJump(transition.showJump && shouldShowJump);
    }
  }, [
    cancelFollowScroll,
    clearSubmittedTurnRunway,
    releaseDisclosureAnchor,
    recordScrollPosition,
    reachTop,
    historyPageHead,
    readingWindow,
    scheduleFollowScroll,
    scrollToBottom,
    messages,
    retainSubmittedReadingPosition,
  ]);

  // A new user turn starts with a Codex-style reading window. The submitted
  // bubble is placed near the top and the answer fills the space below it. Once
  // the reserve is consumed, positionSubmittedTurn hands off to bottom follow.
  useLayoutEffect(() => {
    const previousStartup = queuedStartupRef.current;
    const sameSession = previousStartup.sessionId === sessionId;
    const latestUserId = messages.findLast(message =>
      message.role === "user" && !message.steering && !message.parentToolCallId)?.id;
    const continuingQueuedTurn = sameSession && previousStartup.userId !== undefined &&
      latestUserId === previousStartup.userId;
    const queuedTurnStarted = sameSession && startingQueuedUserId !== undefined &&
      startingQueuedUserId !== previousStartup.userId;
    // Direct sends publish their optimistic user before the running flag. That
    // first commit already renders the row and can flush an older follow RAF or
    // dock resize. Acquire reserve there, not one running-state commit later.
    // Require a new trailing user and continuity with the committed tail: mounts,
    // page prepends, loading/search replacements and canonical echoes aren't sends.
    const previousMessages = previousStartup.messages;
    const insertedUser = sameSession && previousStartup.acceptingSubmission &&
      !sessionLoading && !readingWindow && latestUserId !== undefined &&
      messages.at(-1)?.id === latestUserId &&
      !previousMessages.some(message => message.id === latestUserId) &&
      (previousMessages.length === 0 || messages.some(message => message.id === previousMessages.at(-1)?.id));
    const turnStarted = insertedUser || (presentingTurn && !wasRunningRef.current && !continuingQueuedTurn) || queuedTurnStarted;
    const mountedFirstTurn = mountedFirstUserRef.current !== undefined &&
      mountedFirstUserRef.current === latestUserId && !insertedUser;
    if (turnStarted) mountedFirstUserRef.current = undefined;
    const turnEnded = !presentingTurn && wasRunningRef.current;
    wasRunningRef.current = presentingTurn;
    queuedStartupRef.current = { sessionId, messages,
      acceptingSubmission: !sessionLoading && !readingWindow,
      // Keep the identity through a pre-running canonical echo, then consume
      // the startup marker. A later retry of this same user is a new run.
      userId: startingQueuedUserId ?? (!presentingTurn
        ? (insertedUser ? latestUserId : (continuingQueuedTurn ? previousStartup.userId : undefined))
        : undefined) };
    if (!sameSession || !paneVisible || readingWindow) return;
    if (mountedFirstTurn && userReleasedFollowRef.current) return;
    if (!turnStarted && previousStartup.userId && !presentingTurn &&
        !messages.some(message => message.id === previousStartup.userId)) {
      // Startup failed: do not transfer the removed prompt's runway to an old turn.
      clearSubmittedTurnRunway();
      if (!userReleasedFollowRef.current) pinnedRef.current = true;
      followScrollNow();
      return;
    }
    if (turnEnded && !turnStarted) {
      // A short answer keeps its remaining runway. Never let completion race
      // the placement animation or turn a manual read back into bottom follow.
      followScrollNow();
      return;
    }
    if (!turnStarted) return;
    cancelBottomMotion();
    releaseDisclosureAnchor();
    settledHistoryAnchorRef.current = null;
    cancelFollowScroll();
    cancelSubmittedMotion();
    submittedMotionStartedRef.current = false;
    submittedTurnAnchorOffsetRef.current = undefined;
    submittedTurnReadingPositionRef.current = false;
    followLayoutRef.current = null;
    layoutHeldRef.current = false;
    if (disableSubmittedRunway) {
      clearSubmittedTurnRunway();
      positionedSubmittedUserIdRef.current = undefined;
      pinnedRef.current = true;
      userReleasedFollowRef.current = false;
      setShowJump(false);
      followScrollNow();
      return;
    }
    submittedTurnActiveRef.current = true;
    positionedSubmittedUserIdRef.current = undefined;
    pinnedRef.current = false;
    userReleasedFollowRef.current = false;
    setShowJump(false);
  }, [
    cancelFollowScroll,
    cancelSubmittedMotion,
    followScrollNow,
    cancelBottomMotion,
    presentingTurn,
    startingQueuedUserId,
    sessionId,
    sessionLoading,
    messages,
    readingWindow,
    clearSubmittedTurnRunway,
    disableSubmittedRunway,
    paneVisible,
    releaseDisclosureAnchor,
  ]);

  useLayoutEffect(() => {
    if (!disableSubmittedRunway || (!submittedTurnActiveRef.current && submittedTurnRunwayRef.current === 0)) return;
    clearSubmittedTurnRunway();
    if (!userReleasedFollowRef.current) {
      pinnedRef.current = true;
      setShowJump(false);
      followScrollNow();
    }
  }, [clearSubmittedTurnRunway, disableSubmittedRunway, followScrollNow]);

  // Both optimistic direct insertion and durable queue dispatch own the runway
  // before runtime acknowledgement; neither needs to wait for isRunning.
  // Retry after that row commits, but only once for the submitted row. Resize
  // observation takes over after the initial anchor and detects the hand-off.
  useLayoutEffect(() => {
    if (!paneVisible || !submittedTurnActiveRef.current) return;
    // Steering prompts are excluded here too: they render inline in the turn
    // and must not re-anchor the reserve while the answer is still streaming.
    const latestUser = [...messages]
      .reverse()
      .find((message) => message.role === "user" && !message.steering && !message.parentToolCallId);
    if (
      !latestUser ||
      positionedSubmittedUserIdRef.current === latestUser.id
    ) {
      return;
    }
    const position = () => {
      if (positionSubmittedTurn()) {
        positionedSubmittedUserIdRef.current = latestUser.id;
      }
    };
    if (!positionSubmittedTurn()) {
      const frame = requestAnimationFrame(position);
      return () => cancelAnimationFrame(frame);
    }
    positionedSubmittedUserIdRef.current = latestUser.id;
  }, [presentingTurn, messages, paneVisible, positionSubmittedTurn]);

  // A cursor-only update need not resize or replace any row. Reconcile during
  // this commit through the same owner; manual/hidden panes must remain inert.
  useLayoutEffect(() => {
    scrollToBottom();
  }, [hasMoreBefore, scrollToBottom]);

  useLayoutEffect(() => {
    // A streamed Markdown reflow can briefly shrink the body. Restore reserve
    // and offset in this commit, before a clamped scrollTop reaches the screen.
    followScrollNow("message-layout");
  }, [
    messages,
    isRunning,
    pendingPermission?.requestId,
    askPending,
    approvalPending,
    planningState,
    followScrollNow,
  ]);

  // Every size change goes through the same owner as queued frames. Measuring
  // the body there distinguishes padding growth from real output, including
  // output that merely consumes runway without changing scrollHeight.
  useLayoutEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (paneVisibleRef.current && !pinnedRef.current && !submittedTurnActiveRef.current && settledHistoryAnchorRef.current) {
        restoreHistoryAnchor(scroller, settledHistoryAnchorRef.current);
      }
      followScrollNow("resize-observer");
      if (!pinnedRef.current && !submittedTurnActiveRef.current) {
        refreshJumpVisibility();
      }
    });
    ro.observe(content, { box: "border-box" });
    ro.observe(scroller, { box: "border-box" });
    // Child-only Markdown commits do not run the parent's layout effect. A
    // mutation checkpoint precedes paint even when ResizeObserver has already
    // delivered this frame. Ignore attributes so our own padding writes cannot
    // trigger a feedback loop; geometry-only changes remain with ResizeObserver.
    const mutations = new MutationObserver(() => followScrollNow("mutation-observer"));
    mutations.observe(content, { subtree: true, childList: true, characterData: true });
    return () => { ro.disconnect(); mutations.disconnect(); };
  }, [followScrollNow, refreshJumpVisibility]);

  // Streaming tokens are deferred so the full historical transcript tree does
  // not rebuild at the same priority as the tail. The pane's own first commit is
  // never deferred: its content must be on screen in the commit that reveals it,
  // otherwise the reveal shows one empty frame.
  const firstCommitRef = useRef(true);
  const firstCommit = firstCommitRef.current;
  // A retained pane can receive a newer live snapshot while it is hidden. Do
  // not let useDeferredValue reveal its previous frame first; the reveal itself
  // is a navigation boundary and must paint the snapshot selected for it.
  const paneRevealed = paneVisible && !wasPaneVisibleRef.current;
  // Defer one projection: independently deferred marks can split tool groups
  // a frame after their messages have already painted.
  const snapshot = useMemo(() => ({ messages, compactions }), [messages, compactions]);
  const deferredSnapshot = useDeferredValue(snapshot);
  const deferredMessages = deferredSnapshot.messages;
  // A live turn changes its tail shape (waiting → activity → answer). Deferring
  // that projection can briefly render neither the old tail nor the new one.
  // Keep active sessions synchronous; only settled history is deferred.
  // A newly promoted queue message is a visible hand-off: show it immediately
  // instead of waiting for the deferred history lane after the queue row vanishes.
  const transcriptTailChanged =
    messages.length !== deferredMessages.length ||
    messages.at(-1)?.id !== deferredMessages.at(-1)?.id;
  const renderedMessages =
    readingWindow ||
    firstCommit ||
    paneRevealed ||
    isRunning ||
    transcriptTailChanged
      ? messages
      : deferredMessages;
  const renderedCompactions = renderedMessages === messages ? compactions : deferredSnapshot.compactions;
  const { entries, visible } = useMemo(() => {
    if (previousSessionIdRef.current !== sessionId) {
      previousSessionIdRef.current = sessionId;
      previousEntriesRef.current = [];
    }
    const built = buildTranscriptEntries(renderedMessages, renderedCompactions);
    const entries = reuseTranscriptEntries(previousEntriesRef.current, built.entries);
    previousEntriesRef.current = entries;
    return { entries, visible: built.visible };
  }, [renderedMessages, renderedCompactions, sessionId]);
  // Memoized so a re-render that changed no message (jump pill, loading row,
  // window growth) hands `TranscriptHistory` the same array, letting its
  // comparator bail on identity instead of walking every mounted row.
  // A completed compaction is projected at the checkpoint boundary. During
  // the short window before the resumed response creates a new segment, the
  // old turn stays the live tail and the compaction row follows it; once the
  // resumed response arrives, it becomes the new tail after the boundary.
  const liveTailIndex = useMemo(() => {
    const latestUserIndex = entries.findLastIndex(
      (entry) =>
        entry.kind === "message" &&
        entry.message.role === "user" &&
        !entry.message.steering,
    );
    const assistantTurnIndex = entries.findLastIndex(
      (entry, index) => index > latestUserIndex && entry.kind === "assistant-turn",
    );
    if (assistantTurnIndex >= 0) return assistantTurnIndex;
    if (!isRunning) return entries.length - 1;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index].kind !== "compaction") return index;
    }
    return -1;
  }, [entries, isRunning]);
  const allHistoryEntries = useMemo(
    () => entries.slice(0, Math.max(0, liveTailIndex)),
    [entries, liveTailIndex],
  );
  const tailEntry = liveTailIndex >= 0 ? entries[liveTailIndex] : undefined;
  const tailAfterEntries = useMemo(
    () => (liveTailIndex >= 0 ? entries.slice(liveTailIndex + 1) : entries),
    [entries, liveTailIndex],
  );
  // Only the first empty durable read shows a status; loaded rows remain readable.
  const { coldEntryLoading, finishColdEntry } = useColdTranscriptEntry({
    hasRows: entries.length > 0,
    sessionLoading,
    settleInitial,
    readingWindow,
    searching: searchTarget !== null,
  });
  const settleInitialRef = useRef(settleInitial);
  const settleFirstCommit =
    settleInitialRef.current &&
    !readingWindow &&
    firstCommit;
  const [veilPhase, setVeilPhase] = useState<"covering" | "leaving" | "off">(
    () => ((settleFirstCommit || sessionLoading) && !readingWindow ? "covering" : "off"),
  );
  const veilCovering = veilPhase === "covering";
  // Measurement/floating-control ownership is separate from cold concealment.
  const transcriptOverlayCovering =
    sessionLoading || settleFirstCommit || veilCovering;
  entryCoveringRef.current = transcriptOverlayCovering;
  useLayoutEffect(() => {
    if (!sessionLoading) firstCommitRef.current = false;
    if ((settleFirstCommit || paneRevealed) && !readingWindow && !userReleasedFollowRef.current) {
      entryCoveringRef.current = true;
      setVeilPhase("covering");
    }
  }, [sessionLoading, settleFirstCommit, paneRevealed, readingWindow]);

  // Loaded history and explicit search retain the same physical page cursors.
  const historyEntries = allHistoryEntries;

  const releaseSearchFollow = useCallback((fresh: boolean) => {
    if (fresh) {
      prependHeightRef.current = null;
      historyAnchorRef.current = null;
      historyLoadRef.current = null;
      historyLastAttemptRef.current = null;
      setLoadingOlder(false);
    }
    releaseDisclosureAnchor();
    settledHistoryAnchorRef.current = null;
    cancelFollowScroll();
    cancelSubmittedMotion();
    submittedTurnActiveRef.current = false;
    pinnedRef.current = false;
    userReleasedFollowRef.current = true;
    refreshJumpVisibility();
  }, [cancelFollowScroll, cancelSubmittedMotion, refreshJumpVisibility, releaseDisclosureAnchor]);
  useTranscriptSearchFocus({
    target: searchTarget,
    source: messages.find((message) => message.id === searchTarget?.messageId)?.content ?? "",
    visible: paneVisible,
    scrollRef,
    contentRef,
    contentVersion: historyEntries,
    onNavigate: releaseSearchFollow,
    onPosition: recordScrollPosition,
  });

  // Primary data is enough to enter. Paging and layout changes never delay
  // readable rows or issue speculative prefill reads. Hidden panes do no work.
  useLayoutEffect(() => {
    if (!veilCovering || !paneVisible) return;
    const action = new TranscriptEntryPreparation().step({
      loading: sessionLoading && entries.length === 0,
      eligible: !readingWindow && !searchTarget && !userReleasedFollowRef.current && !submittedTurnActiveRef.current,
    });
    if (action === "reveal") {
      setVeilPhase("leaving");
      finishColdEntry();
    }
  }, [paneVisible, readingWindow, searchTarget, sessionLoading, entries.length, veilCovering, finishColdEntry]);

  useEffect(() => {
    if (veilPhase !== "leaving") return;
    const timer = window.setTimeout(
      () => setVeilPhase("off"),
      TRANSCRIPT_VEIL_FADE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [veilPhase]);

  const minimapMessages = useMemo(() => visible, [visible]);
  const hasEarlierHistory = hasMoreBefore;


  const revealEarlierHistory = useCallback(() => {
    cancelBottomMotion();
    const el = scrollRef.current;
    if (!el) return;
    if (isHistoryRevealPosition(el)) {
      reachTop();
      return;
    }
    releaseDisclosureAnchor();
    settledHistoryAnchorRef.current = null;
    cancelFollowScroll();
    cancelSubmittedMotion();
    submittedTurnActiveRef.current = false;
    pinnedRef.current = false;
    userReleasedFollowRef.current = true;
    refreshJumpVisibility();
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    el.scrollTo({
      top: 0,
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [
    cancelFollowScroll,
    cancelSubmittedMotion,
    cancelBottomMotion,
    reachTop,
    refreshJumpVisibility,
    releaseDisclosureAnchor,
  ]);

  const jumpToLatest = useCallback(() => {
    cancelFollowScroll();
    cancelBottomMotion();
    releaseDisclosureAnchor();
    settledHistoryAnchorRef.current = null;
    clearSubmittedTurnRunway();
    pinnedRef.current = true;
    userReleasedFollowRef.current = false;
    followLayoutRef.current = null;
    layoutHeldRef.current = false;
    setShowJump(false);
    scrollToBottom(
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    );
  }, [cancelBottomMotion, cancelFollowScroll, clearSubmittedTurnRunway, releaseDisclosureAnchor, scrollToBottom]);

  // D269: history progression follows the visible top boundary, not only a
  // native scroll event. A tail page can collapse to less than one viewport,
  // and a fetched page can initially sit outside the mounted window; neither
  // case changes scrollTop, so the old scroll-only trigger could strand both
  // the earlier transcript and the minimap. Re-observing after each window/page
  // transition keeps advancing until the boundary leaves the near-top band or
  // no earlier history remains.
  useEffect(() => {
    const root = scrollRef.current;
    const boundary = historyBoundaryRef.current;
    if (!root || !boundary || !hasEarlierHistory) return;
    // A hidden pane's scroller is unrendered and reports `scrollTop === 0`,
    // which reads as "at the top" and would page history for a session nobody is
    // looking at. The pane re-evaluates when it is revealed, because
    // `paneVisible` is a dependency of this effect.
    if (!paneVisible) return;
    let frame = 0;
    const advanceIfHistoryBoundaryVisible = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (
          submittedTurnActiveRef.current ||
          scrollRef.current !== root ||
          !isHistoryRevealPosition(root, pinnedRef.current)
        ) {
          return;
        }
        reachTop();
      });
    };

    // Covers an underfilled tail immediately, including environments without
    // IntersectionObserver; the observer then owns subsequent visibility changes.
    advanceIfHistoryBoundaryVisible();
    if (typeof IntersectionObserver === "undefined") {
      return () => cancelAnimationFrame(frame);
    }
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) {
          advanceIfHistoryBoundaryVisible();
        }
      },
      {
        root,
        rootMargin: `${HISTORY_REVEAL_THRESHOLD_PX}px 0px 0px 0px`,
      },
    );
    observer.observe(boundary);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
    // A page append changes `messages.length`, which rechecks a boundary that
    // remains visible without depending on a renderer-only mount window.
  }, [
    hasEarlierHistory,
    loadingOlder,
    messages.length,
    paneVisible,
    reachTop,
    historyPageHead,
    sessionId,
  ]);
  return {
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
    veilCovering,
    veilPhase,
    transcriptOverlayCovering,
    coldEntryLoading,
    handleScroll,
    revealEarlierHistory,
    scrollToBottom,
    jumpToLatest,
    disclosureAnchorNotifier,
  };
}
