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
  transcriptEntryMessages,
  type TranscriptEntry,
} from "../../../../lib/assistant-turns";
import {
  createTranscriptSettleState,
  reduceTranscriptSettle,
  TRANSCRIPT_VEIL_FADE_MS,
} from "../../../../lib/transcript-settle";
import {
  growTranscriptWindow,
  reduceTranscriptWindow,
  TRANSCRIPT_INITIAL_MOUNT,
  TRANSCRIPT_WINDOW_MIN,
} from "../../../../lib/transcript-window";
import {
  HISTORY_REVEAL_THRESHOLD_PX,
  isHistoryRevealPosition,
  isRecentScrollGesture,
  isScrollGestureInput,
  reduceTranscriptScroll,
  SCROLL_OWNER_ATTRIBUTE,
  submittedTurnPlacement,
  transcriptHasLayout,
  transcriptMeaningfulDistanceFromBottom,
  TRANSCRIPT_REPIN_THRESHOLD_PX,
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
  compactions?: ContextCompactionMark[];
  hasMoreBefore: boolean;
  onLoadOlder?: () => Promise<void>;
  isRunning: boolean;
  pendingPermission?: PendingPermission;
  askPending: boolean;
  approvalPending: boolean;
  planningState?: PlanningState;
  paneVisible: boolean;
  searchTarget: TranscriptSearchTarget | null;
  readingWindow: boolean;
};

function meaningfulDistanceFromBottom(
  scroller: HTMLElement,
  content: HTMLElement | null,
): number {
  const paddingBottom = content
    ? Number.parseFloat(getComputedStyle(content).paddingBottom)
    : 0;
  return transcriptMeaningfulDistanceFromBottom({
    scrollHeight: scroller.scrollHeight,
    paddingBottom,
    scrollTop: scroller.scrollTop,
    clientHeight: scroller.clientHeight,
  });
}

export function useTranscriptScroll({
  sessionId,
  messages,
  compactions,
  hasMoreBefore,
  onLoadOlder,
  isRunning,
  pendingPermission,
  askPending,
  approvalPending,
  planningState,
  paneVisible,
  searchTarget,
  readingWindow,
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
  const wasRunningRef = useRef(isRunning);
  const submittedTurnRunwayRef = useRef(0);
  // Sending publishes the running flag before the optimistic user row. Keep
  // the last row positioned so the later optimistic commit can be anchored
  // exactly once without moving the viewport on every streamed update.
  const positionedSubmittedUserIdRef = useRef<string | undefined>(undefined);
  const followFrameRef = useRef(0);
  const prependHeightRef = useRef<number | null>(null);
  // Runtime rows can appear/disappear while a provider reconnects. Keep the
  // previous layout metrics so their removal cannot trigger another bottom
  // snap for a reader who is already away from the tail.
  const observedSizeRef = useRef({ scrollHeight: -1, clientHeight: -1 });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showJump, setShowJump] = useState(false);

  // Steady-state cap on mounted history rows (D261). Grows when the user
  // reaches the top of the window; reset per session below.
  const [windowSize, setWindowSize] = useState(TRANSCRIPT_WINDOW_MIN);
  // Read by `reachTop`, which must stay referentially stable for the scroll
  // listener; the projection it describes is only known later in this render.
  const historyLengthRef = useRef(0);
  const previousEntriesRef = useRef<TranscriptEntry[]>([]);
  const previousSessionIdRef = useRef(sessionId);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el || !transcriptHasLayout(el)) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTo({ top: targetTop, behavior });
    // `scrollTo({ behavior: "auto" })` is synchronous. Record the position the
    // scroller actually reached, not the one that was asked for: at a
    // fractional device pixel ratio the browser lands a fraction of a pixel
    // away (asked 841, got 840.909), and the intended value would make the
    // following native scroll event read as the user scrolling up.
    if (behavior === "auto") {
      lastScrollTopRef.current = el.scrollTop;
      lastLaidOutScrollTopRef.current = el.scrollTop;
    }
  }, []);

  // Codex leaves room for the answer below a newly submitted prompt. Keep the
  // prompt near the top of the reading window instead of pinning the transcript
  // to the composer; streamed output can then grow naturally underneath it.
  const positionSubmittedTurn = useCallback(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    const latestUser = [...messages].reverse().find((message) => message.role === "user");
    // A queued/in-turn instruction is already part of the running canvas. Do
    // not skip past it and accidentally re-anchor an older ordinary prompt.
    if (
      !scroller ||
      !content ||
      !latestUser ||
      latestUser.steering ||
      !transcriptHasLayout(scroller)
    ) return false;
    const row = content.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(latestUser.id)}"]`,
    );
    if (!row) return false;
    const scrollerRect = scroller.getBoundingClientRect();
    const rowTop = row.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop;
    const { runway, targetTop } = submittedTurnPlacement({
      rowTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      currentRunway: submittedTurnRunwayRef.current,
    });
    submittedTurnRunwayRef.current = runway;
    content.style.setProperty("--submitted-turn-runway", `${runway}px`);
    // Reading scrollHeight after changing the custom property flushes the new
    // tail reserve, so this scroll is no longer clamped below the target.
    void scroller.scrollHeight;
    scroller.scrollTo({ top: targetTop, behavior: "auto" });
    lastScrollTopRef.current = scroller.scrollTop;
    lastLaidOutScrollTopRef.current = scroller.scrollTop;
    return true;
  }, [messages]);

  const cancelFollowScroll = useCallback(() => {
    cancelAnimationFrame(followFrameRef.current);
    followFrameRef.current = 0;
  }, []);

  // A manual disclosure (a tool, thinking or activity title; #324) hands this
  // scroller the very title it was toggled from, before the expansion state
  // changes. Follow mode is left first — re-bottoming the expansion is exactly
  // what dragged the clicked title out of view — and the held position is
  // restored from the observer below for every frame of the height transition.
  const enterDisclosureReading = useCallback(() => {
    cancelFollowScroll();
    pinnedRef.current = false;
    setShowJump(true);
  }, [cancelFollowScroll]);
  const recordScrollPosition = useCallback((top: number) => {
    lastScrollTopRef.current = top;
    lastLaidOutScrollTopRef.current = top;
  }, []);
  const {
    notifier: disclosureAnchorNotifier,
    restore: restoreDisclosureAnchor,
    release: releaseDisclosureAnchor,
    isHeld: isDisclosureAnchorHeld,
  } = useDisclosureAnchor(
    scrollRef,
    enterDisclosureReading,
    recordScrollPosition,
  );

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
      lastScrollGestureAtRef.current = performance.now();
      // Real input takes the viewport back from a held disclosure position.
      releaseDisclosureAnchor();
    },
    [releaseDisclosureAnchor],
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

  // This instance belongs to one session for its whole lifetime (ADR 0137), so
  // "activation" is its own first layout: settle at the newest turn before the
  // first paint, with no cross-session state to unwind.
  useLayoutEffect(() => {
    releaseDisclosureAnchor();
    cancelFollowScroll();
    pinnedRef.current = true;
    setShowJump(false);
    scrollToBottom();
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
      releaseDisclosureAnchor();
      cancelFollowScroll();
      // Do not read `el.scrollTop` here: the hide CSS has already skipped
      // rendering, so the box reports 0. Restore the last laid-out offset.
      retainedScrollTopRef.current = lastLaidOutScrollTopRef.current;
      return;
    }
    if (!becameVisible) return;
    if (pinnedRef.current) {
      scrollToBottom();
      return;
    }
    const retained = retainedScrollTopRef.current;
    if (retained === null) return;
    el.scrollTop = retained;
    lastScrollTopRef.current = retained;
    lastLaidOutScrollTopRef.current = retained;
  }, [cancelFollowScroll, paneVisible, releaseDisclosureAnchor, scrollToBottom]);

  // A hidden pane must not chase its stream: its scroller has no visible
  // viewport, and the measurements a follow scroll depends on are unreliable
  // while it is out of view. It re-anchors when it is revealed instead.
  const paneVisibleRef = useRef(paneVisible);
  paneVisibleRef.current = paneVisible;
  const scheduleFollowScroll = useCallback(() => {
    if (!paneVisibleRef.current) return;
    // A held disclosure position wins over a queued follow frame: re-asserting
    // the bottom here would move the title the reader just toggled even though
    // the observer below already refuses to.
    if (!pinnedRef.current || followFrameRef.current !== 0) return;
    if (isDisclosureAnchorHeld()) return;
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = 0;
      if (paneVisibleRef.current && pinnedRef.current) scrollToBottom();
    });
  }, [isDisclosureAnchorHeld, scrollToBottom]);

  // Re-pins before the browser paints. A ResizeObserver callback runs after
  // layout and before paint, so a `requestAnimationFrame` requested from it
  // lands in the *next* frame: the current frame painted the grown content
  // unpinned and the next one snapped it back, which read as the transcript
  // twitching whenever a row changed height after mount (D287). Scrolling from
  // inside the callback costs nothing extra (layout is already clean) and
  // cannot resize the observed box, so it never re-triggers the observer.
  //
  // A manual disclosure holds the title the reader toggled (#324) and is
  // restored first: its height can keep changing for several frames, and
  // re-pinning on any one of them is what dragged that title out of view.
  const followScrollNow = useCallback(() => {
    if (paneVisibleRef.current && restoreDisclosureAnchor()) return;
    if (!paneVisibleRef.current || !pinnedRef.current) return;
    cancelFollowScroll();
    // A submitted turn intentionally leaves a reading runway above the
    // composer. Reapply that anchor only while the automatic reading window is
    // still active. Once the reader deliberately scrolls back to the bottom,
    // `userReleasedFollowRef` is cleared and raw-bottom follow must win; using
    // the runway anchor again here would make the viewport oscillate between
    // two scroll targets on every streamed layout update.
    if (
      isRunning &&
      userReleasedFollowRef.current &&
      positionSubmittedTurn()
    ) return;
    scrollToBottom();
  }, [
    cancelFollowScroll,
    isRunning,
    positionSubmittedTurn,
    restoreDisclosureAnchor,
    scrollToBottom,
  ]);

  useEffect(() => cancelFollowScroll, [cancelFollowScroll]);

  const loadOlder = useCallback(() => {
    const el = scrollRef.current;
    // Paging is a reading gesture, so a hidden pane never initiates one.
    if (!paneVisibleRef.current) return;
    if (!el || !hasMoreBefore || loadingOlder || !onLoadOlder) {
      return;
    }
    // Prepending rows changes scrollHeight. Capture the old height so the
    // user's viewport stays anchored to the same message after the page lands.
    prependHeightRef.current = el.scrollHeight;
    setLoadingOlder(true);
    void onLoadOlder().finally(() => setLoadingOlder(false));
  }, [hasMoreBefore, loadingOlder, onLoadOlder]);

  /**
   * Reaching the top escalates in two stages (D261): mount more of what is
   * already loaded, and only fetch an older page once the window covers all of
   * it. Both stages anchor the viewport the same way, because both change
   * scrollHeight above the rows the user is reading.
   */
  const reachTop = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const grown = growTranscriptWindow(windowSize, historyLengthRef.current);
    if (grown !== windowSize) {
      // Mounting rows above the viewport changes scrollHeight exactly the way a
      // fetched page does, so it takes the same anchor.
      prependHeightRef.current = el.scrollHeight;
      setWindowSize(grown);
      return;
    }
    loadOlder();
  }, [loadOlder, windowSize]);

  // Anchors the viewport whenever rows appear above it — a fetched older page
  // (`messages.length`) or a grown mounted window (`windowSize`, D261). Both add
  // height above the reading position, so both are corrected here before paint.
  useLayoutEffect(() => {
    const previousHeight = prependHeightRef.current;
    if (previousHeight === null) return;
    const el = scrollRef.current;
    prependHeightRef.current = null;
    if (!el) return;
    const delta = el.scrollHeight - previousHeight;
    if (delta <= 0) return;
    el.scrollTop += delta;
    lastScrollTopRef.current = el.scrollTop;
    if (transcriptHasLayout(el)) lastLaidOutScrollTopRef.current = el.scrollTop;
  }, [messages.length, windowSize]);



  // Follow the stream only while the user is pinned to the bottom; a manual
  // scroll up pauses following and surfaces the jump-to-latest pill.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const meaningfulDistance = meaningfulDistanceFromBottom(el, contentRef.current);
    const shouldShowJump = meaningfulDistance > TRANSCRIPT_REPIN_THRESHOLD_PX;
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
      if (gesturing && transition.pinned) userReleasedFollowRef.current = false;
      setShowJump(transition.showJump && shouldShowJump);
    }
  }, [cancelFollowScroll, reachTop, readingWindow, scheduleFollowScroll]);

  // A new user turn gets a Codex-style reading window: the submitted bubble is
  // near the top and the assistant can stream into the space below it. Queue
  // guidance does not enter this branch because the turn is already running.
  useLayoutEffect(() => {
    const turnStarted = isRunning && !wasRunningRef.current;
    const turnEnded = !isRunning && wasRunningRef.current;
    wasRunningRef.current = isRunning;
    if (!paneVisible) return;
    if (!isRunning) positionedSubmittedUserIdRef.current = undefined;
    if (turnEnded && !userReleasedFollowRef.current) {
      // Streaming edits may emit a clamp before ResizeObserver sees the final
      // code block height. Re-anchor once the turn settles, unless the user
      // actually scrolled away to read history.
      releaseDisclosureAnchor();
      cancelFollowScroll();
      pinnedRef.current = true;
      setShowJump(false);
      scrollToBottom();
      scheduleFollowScroll();
      return;
    }
    if (!turnStarted) return;
    releaseDisclosureAnchor();
    cancelFollowScroll();
    pinnedRef.current = false;
    // Treat the automatic anchor like a deliberate reading position so the
    // completed turn does not snap back to the composer after streaming ends.
    userReleasedFollowRef.current = true;
    setShowJump(false);
    if (!positionSubmittedTurn()) {
      requestAnimationFrame(() => {
        positionSubmittedTurn();
      });
    }
  }, [
    cancelFollowScroll,
    isRunning,
    paneVisible,
    positionSubmittedTurn,
    releaseDisclosureAnchor,
    scrollToBottom,
  ]);

  // `sendPrompt` flips `isRunning` before inserting the optimistic user row.
  // The turn-start pass can therefore anchor to the previous prompt. Re-run
  // it when the new row commits, but only once for that row id.
  useLayoutEffect(() => {
    if (!paneVisible || !isRunning) return;
    const latestUser = [...messages].reverse().find((message) => message.role === "user");
    if (
      !latestUser ||
      latestUser.steering ||
      positionedSubmittedUserIdRef.current === latestUser.id
    ) {
      return;
    }
    const position = () => {
      if (positionSubmittedTurn()) {
        positionedSubmittedUserIdRef.current = latestUser.id;
      }
    };
    if (!positionSubmittedTurn()) requestAnimationFrame(position);
    else positionedSubmittedUserIdRef.current = latestUser.id;
  }, [isRunning, messages, paneVisible, positionSubmittedTurn]);

  useLayoutEffect(() => {
    scheduleFollowScroll();
  }, [
    messages,
    isRunning,
    pendingPermission?.requestId,
    askPending,
    approvalPending,
    planningState,
    scheduleFollowScroll,
  ]);

  // Streamed Markdown, late images, and diagrams can grow the content without
  // a React commit, so pinned follow is kept in sync from the observed layout.
  // A runtime row disappearing is different: snapping to the smaller bottom is
  // the downward jump users see. Only growth (or a viewport resize) is allowed
  // to follow here.
  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === "undefined") return;
    observedSizeRef.current = {
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    };
    const ro = new ResizeObserver(() => {
      const previous = observedSizeRef.current;
      const current = {
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
      };
      observedSizeRef.current = current;
      if (
        current.scrollHeight > previous.scrollHeight ||
        current.clientHeight !== previous.clientHeight
      ) {
        if (pinnedRef.current) {
          followScrollNow();
        } else {
          // The stream is intentionally anchored above the growing tail. Only
          // show the jump affordance once meaningful transcript text, rather
          // than the composer/runway padding, is below the viewport.
          setShowJump(
            meaningfulDistanceFromBottom(scroller, content) >
              TRANSCRIPT_REPIN_THRESHOLD_PX,
          );
        }
      }
    });
    ro.observe(content, { box: "border-box" });
    ro.observe(scroller, { box: "border-box" });
    return () => ro.disconnect();
  }, [followScrollNow]);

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
  const deferredMessages = useDeferredValue(messages);
  const deferredCompactions = useDeferredValue(compactions);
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
  const renderedCompactions =
    firstCommit || paneRevealed || isRunning ? compactions : deferredCompactions;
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
  // Published for `reachTop`, which is declared above this projection but only
  // runs from a scroll event, long after this render committed.
  historyLengthRef.current = allHistoryEntries.length;

  // Progressive hydration, now scoped to this pane's own first commit
  // (ADR 0137): mount only the bottom portion of the transcript when the pane
  // mounts, then expand to the steady-state window after paint, with a spacer
  // holding the scroll height. Because the instance belongs to one session, the
  // gate is plain local mount state rather than a comparison against whichever
  // session was rendered last.
  //
  // The gate has to be derived during render, not set from an effect. Deciding
  // it from a layout effect mounted the *whole* history first and only then cut
  // it back to the budget, so a long session built its entire DOM, discarded it,
  // and rebuilt it, which is the opposite of what bounding the first commit is
  // for.
  //
  // The expansion target is the mounted window (D261), not the whole history: a
  // paged-in session used to end up with every row mounted for good, retaining
  // its Markdown and highlighting for rows nobody was looking at.
  const [hydrationTick, setHydrationTick] = useState(0);
  const hydrationBounded =
    !readingWindow && firstCommit && allHistoryEntries.length > TRANSCRIPT_INITIAL_MOUNT;
  // The bounded commit and the expansion must show the transcript at the same
  // place. A spacer sized from a per-entry guess cannot match the rows it stands
  // in for, so the expansion moved the visible text by the estimate error - the
  // reported page-flip jitter on a session switch. The spacer now only reserves
  // enough height to make the bottom reachable, and the expansion re-pins the
  // exact bottom in the same layout phase it commits in.
  //
  // The "needs re-anchoring" flag is derived from which session was bounded, not
  // written during render: StrictMode double-renders and abandoned concurrent
  // renders would otherwise leave a plain boolean ref set and re-bottom a
  // transcript the user had scrolled up in.
  const boundedFirstCommitRef = useRef(false);
  useEffect(() => {
    if (!hydrationBounded) {
      // An empty first paint must not spend this gate: revalidation can still
      // land a long transcript that needs the bounded expand and re-bottom.
      if (allHistoryEntries.length > 0) firstCommitRef.current = false;
      return;
    }
    boundedFirstCommitRef.current = true;
    const frame = requestAnimationFrame(() => {
      firstCommitRef.current = false;
      setHydrationTick((tick) => tick + 1);
    });
    return () => cancelAnimationFrame(frame);
    // `hydrationTick` is a dependency so a pane whose expansion is still queued
    // re-evaluates instead of holding a stale frame.
  }, [allHistoryEntries.length, hydrationBounded, hydrationTick]);

  // Settle veil (D287). A bounded first commit means the transcript is long
  // enough for its geometry to keep moving for several frames after mount: the
  // expansion, then rows whose height resolves only once laid out. Rather than
  // painting that motion, an opaque skeleton covers the scroller until the
  // geometry has held still (or a hard time cap passes) and then fades out.
  // Short transcripts mount in one commit and never show the veil. The phase is
  // initialised from the first render's own gate so the veil is in the commit
  // that reveals the pane, not one frame later.
  const [veilPhase, setVeilPhase] = useState<"covering" | "leaving" | "off">(
    () => (hydrationBounded ? "covering" : "off"),
  );
  const veilCovering = veilPhase === "covering";

  const transcriptWindow = reduceTranscriptWindow({
    historyLength: allHistoryEntries.length,
    windowSize: readingWindow ? allHistoryEntries.length : windowSize,
    initialCommit: hydrationBounded,
  });
  // Memoized so unrelated re-renders (jump pill, loading row) hand
  // `TranscriptHistory` the same array and it can bail on identity instead of
  // walking every mounted row.
  const historyEntries = useMemo(
    () =>
      transcriptWindow.bounded
        ? allHistoryEntries.slice(-transcriptWindow.mounted)
        : allHistoryEntries,
    [allHistoryEntries, transcriptWindow.bounded, transcriptWindow.mounted],
  );

  const releaseSearchFollow = useCallback((fresh: boolean) => {
    if (fresh) prependHeightRef.current = null;
    releaseDisclosureAnchor();
    cancelFollowScroll();
    pinnedRef.current = false;
    userReleasedFollowRef.current = true;
    setShowJump(true);
  }, [cancelFollowScroll, releaseDisclosureAnchor]);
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

  // Runs in the same layout phase the expansion commits in, before the browser
  // paints it, so mounting the remaining history cannot move the rows the user
  // is already looking at. A user who scrolled up during the bounded frame keeps
  // their position: only a still-pinned transcript is re-bottomed.
  useLayoutEffect(() => {
    if (hydrationBounded || !boundedFirstCommitRef.current) return;
    boundedFirstCommitRef.current = false;
    if (!pinnedRef.current) return;
    cancelFollowScroll();
    scrollToBottom();
  }, [cancelFollowScroll, hydrationBounded, hydrationTick, scrollToBottom]);

  // Sample the scroller once per frame from the expansion commit onward and
  // lift the veil once the geometry has stopped moving. The bounded commit
  // itself is not sampled: the expansion that follows it changes the height by
  // design. Each sample also re-pins a still-pinned transcript, so the frame the
  // veil reveals is already at the newest turn. A hidden pane pauses sampling
  // (its scroller reports no usable geometry) and resumes when revealed.
  useEffect(() => {
    if (!veilCovering || hydrationBounded || !paneVisible) return;
    const el = scrollRef.current;
    if (!el) return;
    let state = createTranscriptSettleState(performance.now());
    let frame = 0;
    const sample = () => {
      frame = 0;
      if (pinnedRef.current) scrollToBottom();
      const step = reduceTranscriptSettle(
        state,
        { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
        performance.now(),
      );
      state = step.state;
      if (step.settled) {
        setVeilPhase("leaving");
        return;
      }
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(frame);
  }, [hydrationBounded, paneVisible, scrollToBottom, veilCovering]);

  useEffect(() => {
    if (veilPhase !== "leaving") return;
    const timer = window.setTimeout(
      () => setVeilPhase("off"),
      TRANSCRIPT_VEIL_FADE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [veilPhase]);

  // The minimap must describe the mounted rows, not every loaded message: it
  // resolves a click by looking up the marker's node in the scroller, so a dash
  // for a withheld row would jump nowhere (D261).
  const minimapMessages = useMemo(
    () =>
      transcriptWindow.bounded
        ? transcriptEntryMessages(
            [
              ...historyEntries,
              ...(tailEntry ? [tailEntry] : []),
              ...tailAfterEntries,
            ],
          )
        : visible,
    [historyEntries, tailAfterEntries, tailEntry, transcriptWindow.bounded, visible],
  );
  const hasEarlierHistory = transcriptWindow.hiddenAbove > 0 || hasMoreBefore;


  const revealEarlierHistory = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (isHistoryRevealPosition(el)) {
      reachTop();
      return;
    }
    releaseDisclosureAnchor();
    cancelFollowScroll();
    pinnedRef.current = false;
    setShowJump(true);
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    el.scrollTo({
      top: 0,
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [cancelFollowScroll, reachTop, releaseDisclosureAnchor]);

  const jumpToLatest = useCallback(() => {
    releaseDisclosureAnchor();
    pinnedRef.current = true;
    userReleasedFollowRef.current = false;
    setShowJump(false);
    scrollToBottom(
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    );
  }, [releaseDisclosureAnchor, scrollToBottom]);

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
    // `hiddenAbove` is a dependency because an IntersectionObserver does not
    // re-notify while the boundary stays continuously visible: growing the
    // window changes neither `messages.length` nor the intersection state, so
    // without it a still-underfilled transcript would advance exactly once and
    // then stall with loaded rows unmounted. Each re-run performs one bounded
    // growth step, so the escalation stays monotonic and terminates when the
    // window covers the loaded history or the boundary leaves the band.
  }, [
    hasEarlierHistory,
    hydrationTick,
    loadingOlder,
    messages.length,
    paneVisible,
    reachTop,
    sessionId,
    transcriptWindow.hiddenAbove,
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
    hydrationBounded,
    veilCovering,
    veilPhase,
    handleScroll,
    revealEarlierHistory,
    scrollToBottom,
    jumpToLatest,
    disclosureAnchorNotifier,
  };
}
