/**
 * A trigger-anchored floating menu for renderer surfaces.
 *
 * Settings cards clip their overflow (`.settings-panel` draws the frame with
 * `overflow: hidden`), so an anchored surface cannot be an absolutely
 * positioned child: it portals to `document.body` as a fixed layer and is
 * placed from the trigger's rect. The placement, close and reposition rules
 * follow the font picker, which solved the same problem first.
 *
 * The menu is measured before it is revealed, so `is-open` gates visibility:
 * a `visibility: hidden` surface cannot take focus, and an unmeasured one
 * would flash at the viewport origin.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

const MARGIN = 8;
const GAP = 6;

export type AnchoredMenuProps = {
  open: boolean;
  onClose: () => void;
  /** Rendered inside the row; receives the ref the menu anchors to. */
  trigger: (ref: React.RefObject<HTMLButtonElement | null>) => ReactNode;
  /** Optional external anchor for surfaces that do not render a trigger here. */
  anchorRef?: React.RefObject<HTMLElement | null>;
  /** Optional separate anchor used only for measuring and positioning. */
  positionAnchorRef?: React.RefObject<HTMLElement | null>;
  children: ReactNode;
  /** Class for the portaled surface; `is-open` is appended once measured. */
  menuClassName: string;
  label: string;
  role?: "listbox" | "menu" | "dialog";
  /** Extra class for the row-level wrapper that owns the trigger. */
  className?: string;
  /** Aligns the menu's right edge with the trigger's; defaults to left. */
  align?: "start" | "end";
  /**
   * Where to put focus after the menu is measured. `selected` keeps Enter on
   * the current option (default-model picker). `input` is for searchable menus.
   */
  initialFocus?: "selected" | "input" | "none";
  /** Prefer opening above the anchor for composer-style bottom docks. */
  side?: "top" | "bottom";
  /** Keep the surface the same width as the anchor, e.g. autocomplete. */
  matchAnchorWidth?: boolean;
  /** Keyboard handling for the portaled surface. */
  onMenuKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  /**
   * When false, closing does not move focus back to the trigger. Used when a
   * selection just revealed another field that should take focus instead.
   */
  restoreFocus?: boolean;
};

export function AnchoredMenu({
  open,
  onClose,
  trigger,
  anchorRef,
  positionAnchorRef,
  children,
  menuClassName,
  label,
  role = "listbox",
  className,
  align = "start",
  initialFocus = "selected",
  side = "bottom",
  matchAnchorWidth = false,
  onMenuKeyDown,
  restoreFocus = true,
}: AnchoredMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    width?: number;
  } | null>(null);

  useEffect(() => {
    if (!open) setPosition(null);
  }, [open]);

  /* Closing returns focus to the trigger so Tab order does not jump to <body>. */
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    if (restoreFocus) (anchorRef?.current ?? triggerRef.current)?.focus();
  }, [anchorRef, open, restoreFocus]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !rootRef.current?.contains(target) &&
        !anchorRef?.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        onClose();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Capture + stop so a parent overlay (add-provider dialog) does not
      // close on the same Escape that dismisses this menu.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    // Capture pointerdown so React handlers or focus changes on the clicked
    // surface cannot swallow the outside-click dismissal.
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [anchorRef, onClose, open]);

  const updatePosition = useCallback(() => {
    const anchor = positionAnchorRef?.current ?? anchorRef?.current ?? triggerRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const anchorRect = anchor.getBoundingClientRect();
    // A trigger scrolled out of the settings viewport has no sensible anchor.
    if (anchorRect.bottom <= 0 || anchorRect.top >= window.innerHeight) {
      onClose();
      return;
    }
    const menuRect = menu.getBoundingClientRect();
    const width = matchAnchorWidth ? anchorRect.width : undefined;
    const surfaceWidth = width ?? menuRect.width;
    const maxLeft = Math.max(MARGIN, window.innerWidth - surfaceWidth - MARGIN);
    const preferredLeft =
      align === "end" ? anchorRect.right - surfaceWidth : anchorRect.left;
    const left = Math.min(Math.max(MARGIN, preferredLeft), maxLeft);
    const below = anchorRect.bottom + GAP;
    const above = anchorRect.top - menuRect.height - GAP;
    const maxTop = Math.max(MARGIN, window.innerHeight - menuRect.height - MARGIN);
    const preferredTop = side === "top" ? above : below;
    const fallbackTop = side === "top" ? below : above;
    const preferredFits = preferredTop >= MARGIN && preferredTop <= maxTop;
    const fallbackFits = fallbackTop >= MARGIN && fallbackTop <= maxTop;
    const top = preferredFits
      ? preferredTop
      : fallbackFits
        ? fallbackTop
        : Math.min(Math.max(MARGIN, preferredTop), maxTop);
    setPosition((previous) =>
      previous &&
      previous.top === top &&
      previous.left === left &&
      previous.width === width
        ? previous
        : { top, left, width },
    );
  }, [align, anchorRef, matchAnchorWidth, onClose, positionAnchorRef, side]);

  useLayoutEffect(() => {
    if (!open) return;
    // Measure synchronously, before the browser paints. Deferring the first
    // measurement to `requestAnimationFrame` meant the menu's opening frame was
    // laid out from the previous (unmeasured) position and painted with the
    // anchor's size guess. When the callback then read the real menu height the
    // surface was re-placed, which is the jump seen on the first open of a menu
    // whose content had not been laid out yet (the model list). Reading a layout
    // property here forces the pending layout first, so the frame that reaches the
    // screen is already the measured one.
    updatePosition();
    // Fonts change line heights and therefore the menu's height. On a first open
    // the UI face may still be loading, so re-run once the faces settle; this is
    // a no-op when they are already available.
    let cancelled = false;
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.ready?.then(() => {
      if (!cancelled) updatePosition();
    });
    // One animation frame still runs after this effect: it catches sizes that
    // settle only after paint (images, nested content-visibility) without letting
    // an unmeasured frame become visible.
    const frame = window.requestAnimationFrame(updatePosition);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [open, children, updatePosition]);

  useEffect(() => {
    if (!open || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updatePosition);
    if (menuRef.current) observer.observe(menuRef.current);
    const positionAnchor = positionAnchorRef?.current ?? anchorRef?.current;
    if (positionAnchor) observer.observe(positionAnchor);
    return () => observer.disconnect();
  }, [anchorRef, open, positionAnchorRef, updatePosition]);

  /*
    Move focus into the menu once it is measured and visible: a keyboard user
    who opened it would otherwise still be on the trigger, and a
    `visibility: hidden` surface cannot take focus. The current option is
    preferred so Enter re-confirms rather than silently picking the first row;
    searchable menus opt into the filter field instead.
  */
  useEffect(() => {
    if (!open || !position) return;
    const frame = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      if (initialFocus === "none") return;
      if (initialFocus === "input") {
        menu.querySelector<HTMLElement>("input:not([disabled])")?.focus();
        return;
      }
      const current = menu.querySelector<HTMLElement>(
        '[aria-selected="true"]:not([disabled])',
      );
      const target =
        current ?? menu.querySelector<HTMLElement>("button:not([disabled])");
      target?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialFocus, open, position]);

  useEffect(() => {
    if (!open) return;
    const onViewportChange = (event: Event) => {
      // Scrolling inside the menu cannot move a fixed layer, so skip it rather
      // than forcing a layout read on every scroll tick.
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      updatePosition();
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, updatePosition]);

  return (
    <div className={className} ref={rootRef}>
      {trigger(triggerRef)}
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              className={`${menuClassName}${position ? " is-open" : ""}`}
              role={role}
              aria-label={label}
              onKeyDown={onMenuKeyDown}
              style={
                position
                  ? {
                      top: `${position.top}px`,
                      left: `${position.left}px`,
                      ...(position.width === undefined
                        ? {}
                        : { width: `${position.width}px` }),
                    }
                  : undefined
              }
            >
              {children}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
