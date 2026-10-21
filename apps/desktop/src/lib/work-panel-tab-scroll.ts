/**
 * Scroll position that keeps the active work-panel tab, including its close
 * button, inside the tab strip's own scrollport.
 *
 * The previous implementation compared `tab.offsetLeft` against
 * `strip.scrollLeft`. Those are different coordinate spaces: `.work-panel-tab-strip`
 * is not a positioned element, so a tab's `offsetParent` is the `position:
 * relative` `.work-panel` behind it, and `offsetLeft` therefore includes the
 * resize handle and header inset. The strip's `scrollLeft` does not. The mismatch
 * left the last tab's close button clipped behind the action lane. Callers must
 * pass coordinates measured against the strip itself (a bounding-rect
 * difference), and the strip's own `scroll-padding-inline` so the reserved
 * gutter is honoured.
 */

export type TabScrollInput = {
  /** Tab left edge in the strip's scroll coordinate space. */
  tabLeft: number;
  tabWidth: number;
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  /** Reserved gutter before the first tab (`scroll-padding-inline-start`). */
  insetStart: number;
  /** Reserved gutter after the last tab (`scroll-padding-inline-end`). */
  insetEnd: number;
};

/**
 * Returns the scroll position to apply, or `null` when the tab is already fully
 * visible and the strip must not move.
 */
export function tabScrollPosition(input: TabScrollInput): number | null {
  const {
    tabLeft,
    tabWidth,
    scrollLeft,
    clientWidth,
    scrollWidth,
    insetStart,
    insetEnd,
  } = input;
  if (clientWidth <= 0) return null;

  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  const visibleLeft = scrollLeft + insetStart;
  const visibleRight = scrollLeft + clientWidth - insetEnd;
  const tabRight = tabLeft + tabWidth;

  // A tab wider than the usable viewport can never satisfy both edges, and
  // honouring the left edge first would scroll right, then back left on the next
  // pass, forever. Such a tab keeps its close button reachable instead: the
  // title is truncated anyway, and the close button is what needs a hit target.
  const usable = clientWidth - insetStart - insetEnd;
  const tooWide = tabWidth > usable;

  let target: number | null = null;
  if (!tooWide && tabLeft < visibleLeft) {
    // Align the tab's left edge with the start gutter.
    target = tabLeft - insetStart;
  } else if (tabRight > visibleRight) {
    // Pull the right edge inside the end gutter so the close button stays
    // clickable instead of sitting under the fixed action lane.
    target = tabRight - clientWidth + insetEnd;
  }
  if (target === null) return null;

  const clamped = Math.min(maxScroll, Math.max(0, target));
  // A tab wider than the viewport cannot satisfy both edges; when the clamp
  // lands where we already are, report "no movement" rather than re-assigning
  // scrollLeft on every layout pass.
  if (Math.abs(clamped - scrollLeft) < 0.5) return null;
  return clamped;
}

/** Read the strip's own `scroll-padding-inline` values as pixels. */
export function readScrollPadding(
  style: Pick<
    CSSStyleDeclaration,
    "scrollPaddingInlineStart" | "scrollPaddingInlineEnd"
  >,
): { insetStart: number; insetEnd: number } {
  const parse = (value: string) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  return {
    insetStart: parse(style.scrollPaddingInlineStart),
    insetEnd: parse(style.scrollPaddingInlineEnd),
  };
}
