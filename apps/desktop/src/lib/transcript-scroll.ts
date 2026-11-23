export const TRANSCRIPT_REPIN_THRESHOLD_PX = 48;

/** Arrow visibility only; independent of follow ownership and repinning. */
export const TRANSCRIPT_JUMP_THRESHOLD_PX = 24;

/**
 * Distance at which a reader who left the tail is treated as back at the end.
 *
 * One transcript row is `--text-base` (14px) times `--chat-reading-leading`
 * (1.75) = 24.5px, plus an 8px `--chat-transcript-row-gap`, so a prose row
 * occupies 32.5px. A queued prompt row is a fixed 34px and a compact
 * changed-files row is about 31px. Sizing the repin distance to the tallest
 * trailing row (34px) means "less than one full row still to scroll" counts as
 * the end, whatever row happens to sit last.
 *
 * This is deliberately a pure geometry test rather than a gesture test. The
 * earlier rule also required a recent input event and a >1px downward step,
 * which failed exactly when a reader dragged the scrollbar to the bottom:
 * the 200ms gesture window could expire before the final scroll event, and the
 * clamped last step is often 0px wide.
 */
export const TRANSCRIPT_REPIN_DISTANCE_PX = 34;

/**
 * Distance to the meaningful end of the transcript. Exclude artificial tail
 * padding from the content extent, but exclude actual composer occlusion from
 * the readable viewport too. Answer runway is padding, not occlusion.
 */
export function transcriptMeaningfulDistanceFromBottom({
  scrollHeight,
  paddingBottom = 0,
  bottomInset = 0,
  scrollTop,
  clientHeight,
}: {
  scrollHeight: number;
  paddingBottom?: number;
  bottomInset?: number;
  scrollTop: number;
  clientHeight: number;
}): number {
  const reservedBottom = Number.isFinite(paddingBottom) ? Math.max(0, paddingBottom) : 0;
  const occludedBottom = Number.isFinite(bottomInset)
    ? Math.min(Math.max(0, clientHeight), Math.max(0, bottomInset))
    : 0;
  return Math.max(0, scrollHeight - reservedBottom - scrollTop - (clientHeight - occludedBottom));
}

/**
 * Sub-pixel slack for scroll events that no user input produced.
 *
 * A fractional device pixel ratio makes the browser report a position a
 * fraction of a pixel away from the `scrollTop` a layout correction asked for
 * (at DPR 1.1: asked for 841, reported 840.909). Compared strictly that
 * fraction reads as the user scrolling up and drops follow mode. Callers pass
 * `tolerancePx: 0` for anything a real gesture produced, so an intentional
 * one-pixel scroll still unpins.
 */
export const TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX = 1;

/**
 * Near-top band that grows the mounted window or fetches an older page (D269).
 * Shared by the scroll handler and the history-boundary observer so the two
 * triggers cannot drift apart.
 */
export const HISTORY_REVEAL_THRESHOLD_PX = 600;

export type TranscriptScrollerGeometry = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

export type SubmittedTurnPlacement = {
  /** Extra tail space required before the requested reading offset is reachable. */
  runway: number;
  /** Absolute scrollTop that places the submitted row in the upper reading band. */
  targetTop: number;
};

/**
 * Give a newly submitted prompt an answer canvas below it.
 *
 * A scroll request alone cannot place the last row near the top: the browser
 * clamps it to `scrollHeight - clientHeight`. Remove the previous runway from
 * the measurement so a later turn replaces that reserve instead of counting it
 * as transcript content again.
 */
export function submittedTurnPlacement({
  rowTop,
  scrollHeight,
  clientHeight,
  currentRunway = 0,
  bottomInset = 0,
  topInsetRatio = 0.2,
  topInset = 0,
  anchorTop,
  readingPosition = false,
}: {
  rowTop: number;
  scrollHeight: number;
  clientHeight: number;
  currentRunway?: number;
  /** Composer occlusion, excluding the temporary answer runway. */
  bottomInset?: number;
  topInsetRatio?: number;
  /** Titlebar occlusion: anchor the prompt TOP within the readable area. */
  topInset?: number;
  /** Keep the initial reading position when the dock changes mid-turn. */
  anchorTop?: number;
  /** A reader-selected offset may place the prompt above the viewport. */
  readingPosition?: boolean;
}): SubmittedTurnPlacement {
  const safeTop = Math.max(0, topInset);
  const readableHeight = Math.max(0, clientHeight - Math.max(0, bottomInset) - safeTop);
  const promptTopInset = safeTop + readableHeight * topInsetRatio;
  const requestedTop = Math.max(0, anchorTop ?? rowTop - promptTopInset);
  const targetTop = readingPosition ? requestedTop : Math.min(Math.max(0, rowTop), requestedTop);
  const intrinsicHeight = Math.max(0, scrollHeight - currentRunway);
  // Underfilled content still needs the missing viewport space. Clamping this
  // difference first incorrectly treats empty viewport pixels as answer body.
  const intrinsicMaxTop = intrinsicHeight - clientHeight;
  return {
    runway: Math.ceil(Math.max(0, targetTop - intrinsicMaxTop - 1e-7)),
    targetTop,
  };
}

/** A scroller that has not been measured yet, or is skipped by `content-visibility`. */
export function transcriptHasLayout(
  geometry: Pick<TranscriptScrollerGeometry, "scrollHeight" | "clientHeight">,
): boolean {
  return geometry.clientHeight > 0 && geometry.scrollHeight > 0;
}

/**
 * Whether the visible top should grow or page earlier history (D269).
 *
 * A collapsed box reports `scrollTop === 0` and must not be treated as "the
 * user is reading the top". A pinned overflowing transcript is at (or about
 * to be restored to) the bottom; a stale zero offset there must not page the
 * conversation back to its start. An underfilled pinned tail still advances:
 * it does not overflow, so the top boundary is genuinely in view. Callers pass
 * `pinned` only for an offset their own event did not produce: a real gesture
 * is the reader's position, not stale noise, and must still continue history.
 */
export function isHistoryRevealPosition(
  geometry: TranscriptScrollerGeometry,
  pinned = false,
): boolean {
  if (!transcriptHasLayout(geometry)) return false;
  const overflows = geometry.scrollHeight > geometry.clientHeight + 1;
  if (pinned && overflows) return false;
  return geometry.scrollTop <= HISTORY_REVEAL_THRESHOLD_PX;
}

export type TranscriptScrollInput = {
  previousScrollTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  wasPinned: boolean;
  /** Movement under this many pixels is not movement. */
  tolerancePx?: number;
};

export type TranscriptScrollTransition = {
  distanceFromBottom: number;
  movedUp: boolean;
  movedDown: boolean;
  releasedFollow: boolean;
  pinned: boolean;
  showJump: boolean;
};

/** Keep explicit follow mode separate from the near-bottom visual threshold. */
export function reduceTranscriptScroll({
  previousScrollTop,
  scrollTop,
  scrollHeight,
  clientHeight,
  wasPinned,
  tolerancePx = 0,
}: TranscriptScrollInput): TranscriptScrollTransition {
  const distanceFromBottom = Math.max(
    0,
    scrollHeight - scrollTop - clientHeight,
  );
  const movedUp = scrollTop < previousScrollTop - tolerancePx;
  const movedDown = scrollTop > previousScrollTop + tolerancePx;
  const nearBottom = distanceFromBottom < TRANSCRIPT_REPIN_THRESHOLD_PX;
  const releasedFollow = movedUp && distanceFromBottom > 0;
  const pinned = releasedFollow
    ? false
    : wasPinned || (movedDown && nearBottom);

  return {
    distanceFromBottom,
    movedUp,
    movedDown,
    releasedFollow,
    pinned,
    showJump: !pinned,
  };
}

/**
 * A real user scroll-up gesture (wheel, trackpad, touch, scrollbar drag,
 * keyboard) always precedes its scroll events by at most a frame or two, and
 * keeps firing while the gesture lasts. Programmatic follow scrolling and
 * layout-driven clamps (e.g. the composer collapsing after send) emit scroll
 * events with no preceding input.
 *
 * `handleScroll` releases follow only for events inside this window, so a
 * clamp between a follow `scrollTo` and its native event delivery can never
 * be mistaken for a user scrolling up.
 */
export const TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS = 200;

export function isRecentScrollGesture(
  now: number,
  lastGestureAt: number,
): boolean {
  return now - lastGestureAt <= TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS;
}

/** Keys whose native default moves the scroller the focused element sits in. */
export const SCROLL_GESTURE_KEYS: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/** Marks a scroll container so input can be attributed to the nearest one. */
export const SCROLL_OWNER_ATTRIBUTE = "data-scroll-owner";

export type ScrollInputType =
  | "wheel"
  | "touchstart"
  | "touchmove"
  | "pointerdown"
  | "keydown";

export type ScrollInputContext = {
  /** Pressed key, for a `keydown`. */
  key?: string;
  /** The key event came from a text field, which owns its own key input. */
  editable?: boolean;
  /**
   * A nearer, scrollable owner sits between the event target and this one, so
   * that owner consumes the input (`overscroll-behavior: contain` keeps it
   * there) and this one does not scroll at all.
   */
  nestedOwner?: boolean;
  /**
   * The pointer went down on this owner's own surface — its scrollbar, its
   * padding, or its content — rather than on one of its controls. A press on a
   * control or an editable field is an ordinary click and cannot start a
   * scroll.
   */
  pointerOnScrollSurface?: boolean;
};

/**
 * Whether a nested scroll owner would consume a vertical wheel or touch
 * gesture.
 *
 * Only the vertical axis counts. An element with horizontal overflow alone —
 * a wide `pre` in a marked region, for instance — still lets the gesture chain
 * to the scroller behind it, so that scroller has to own the input; treating it
 * as consumed would leave the outer viewport unmoved but un-followed, and the
 * next follow frame would drag the reader back to the bottom.
 */
export function consumesVerticalScroll(geometry: {
  scrollHeight: number;
  clientHeight: number;
}): boolean {
  return geometry.scrollHeight > geometry.clientHeight + 1;
}

/**
 * Whether a DOM input can actually move *this* container.
 *
 * Only such input may release follow or a held disclosure position. A click on
 * a control, a keystroke in a text field, and a gesture a nested scroller
 * consumes must not: marking them lets the very next programmatic follow
 * scroll look like the user scrolling up.
 */
export function isScrollGestureInput(
  type: ScrollInputType,
  context: ScrollInputContext = {},
): boolean {
  if (context.nestedOwner) return false;
  if (type === "pointerdown") return context.pointerOnScrollSurface === true;
  if (type === "keydown") {
    if (context.editable) return false;
    return context.key !== undefined && SCROLL_GESTURE_KEYS.has(context.key);
  }
  return true;
}

/** One automatic-scroll owner. A reserve is not a manual release or a bottom. */
export function transcriptFollowPhase({ manual, reserve, pinned }: {
  manual: boolean; reserve: boolean; pinned: boolean;
}): "manual" | "reserve" | "follow" {
  if (manual) return "manual";
  if (reserve) return "reserve";
  return pinned ? "follow" : "manual";
}


export type TranscriptFollowLayout = {
  /** Measured content box minus ALL bottom padding (dock and answer runway). */
  bodyHeight: number;
  bottomInset: number;
  clientHeight: number;
  clientWidth: number;
};

/**
 * Only content collapse holds automatic follow. Composer/queue/changed-file
 * height changes redefine the visible bottom and must release that hold.
 * Manual ownership is handled by the caller, and reserve placement consumes
 * remaining runway before handing off to bottom follow.
 */
export function holdTranscriptForLayout(
  previous: TranscriptFollowLayout | null,
  current: TranscriptFollowLayout,
  held: boolean,
): boolean {
  if (!previous) return false;
  const contentGrew = current.bodyHeight > previous.bodyHeight;
  const viewportChanged = current.clientHeight !== previous.clientHeight ||
    current.clientWidth !== previous.clientWidth;
  if (contentGrew || viewportChanged || current.bottomInset !== previous.bottomInset) return false;
  return held || current.bodyHeight < previous.bodyHeight;
}
