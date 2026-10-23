import {
  consumesVerticalScroll,
  SCROLL_OWNER_ATTRIBUTE,
  type ScrollInputContext,
} from "./transcript-scroll";

/** Elements that own a press: clicking one is an ordinary click. */
const CONTROL_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "summary",
  "[contenteditable='true']",
  "[role='button']",
  "[role='link']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='radio']",
].join(", ");

const EDITABLE_SELECTOR = "input, textarea, [contenteditable='true']";

/**
 * Reads what one DOM input event means for `owner`, a marked scroll container
 * (D302 nested scrollers included).
 *
 * Input is attributed to the nearest scroll container that can consume it, so a
 * wheel inside a delegate's dock never counts as the reader scrolling the
 * transcript behind it, and a press on a row control never counts as the start
 * of a scroll at all.
 */
export function readScrollInputContext(
  event: Event,
  owner: Element | null,
  content: Element | null,
): ScrollInputContext {
  const target = event.target;
  const nearestOwner =
    target instanceof Element
      ? target.closest(`[${SCROLL_OWNER_ATTRIBUTE}]`)
      : null;
  const context: ScrollInputContext = {
    nestedOwner:
      nearestOwner !== null &&
      nearestOwner !== owner &&
      consumesVerticalScroll(nearestOwner),
  };
  if (event instanceof KeyboardEvent) {
    context.key = event.key;
    context.editable =
      target instanceof Element &&
      target.closest(EDITABLE_SELECTOR) !== null;
    return context;
  }
  if (event.type === "pointerdown") {
    const inside =
      owner !== null &&
      (target === owner || target === content || owner.contains(target as Node));
    // A plain press on prose/background does not move the viewport. Only a
    // primary press in the native scrollbar gutter may claim mouse scrolling.
    // Touch scrolling is handled by touchstart/touchmove, not a synthetic click.
    const pointer = event as PointerEvent;
    const rect = owner?.getBoundingClientRect();
    const gutter = owner instanceof HTMLElement
      ? Math.max(12, owner.offsetWidth - owner.clientWidth)
      : 12;
    const scrollbarPress = target === owner && rect !== undefined &&
      (pointer.pointerType === "mouse" || !pointer.pointerType) &&
      pointer.button === 0 && consumesVerticalScroll(owner!) &&
      pointer.clientY >= rect.top && pointer.clientY <= rect.bottom &&
      ((pointer.clientX >= rect.right - gutter && pointer.clientX <= rect.right) ||
       (owner instanceof HTMLElement && owner.clientLeft > 0 &&
        pointer.clientX >= rect.left && pointer.clientX < rect.left + owner.clientLeft));
    context.pointerOnScrollSurface =
      inside && scrollbarPress &&
      !(target instanceof Element && target.closest(CONTROL_SELECTOR) !== null);
  }
  return context;
}
