import { useCallback, useLayoutEffect, useRef } from "react";

export const PROCESS_DISCLOSURE_DURATION = 180;
const options: KeyframeAnimationOptions = {
  duration: PROCESS_DISCLOSURE_DURATION,
  easing: "cubic-bezier(0.2, 0, 0, 1)",
  fill: "both",
};
type Row = { element: HTMLElement; rect: DOMRect; opacity: string };
type Snapshot = { height: number; bodyTop: number; bodyWidth: number; rows: Row[] };

/** Manual-only FLIP: never animate mounting, history restoration or streaming.
 * Hidden steps stay mounted already. Temporary animation effects can paint them
 * while closing without changing hidden/inert, cloning prose or retaining React
 * trees. All effects are cancelled at completion, restoring exact natural layout.
 */
export function useProcessDisclosureMotion(open: boolean) {
  const ref = useRef<HTMLElement | null>(null);
  const pending = useRef<Snapshot | null>(null);
  const animations = useRef<Animation[]>([]);
  const cancel = useCallback(() => {
    for (const animation of animations.current) animation.cancel();
    animations.current = [];
  }, []);
  const prepare = useCallback(() => {
    const section = ref.current;
    const body = section?.querySelector<HTMLElement>(":scope > .turn-process-body");
    pending.current = null;
    if (!section || !body || typeof section.animate !== "function" ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cancel();
      return;
    }
    const rect = section.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    pending.current = {
      height: rect.height,
      bodyTop: bodyRect.top - rect.top,
      bodyWidth: bodyRect.width,
      rows: Array.from(body.children).filter((node): node is HTMLElement => node instanceof HTMLElement)
        .map(element => ({ element, rect: element.getBoundingClientRect(), opacity: getComputedStyle(element).opacity }))
        .filter(row => row.rect.height > 0),
    };
    // Capture the current interpolated geometry before cancelling a rapid toggle.
    cancel();
  }, [cancel]);

  useLayoutEffect(() => {
    const before = pending.current;
    pending.current = null;
    const section = ref.current;
    const body = section?.querySelector<HTMLElement>(":scope > .turn-process-body");
    if (!before || !section || !body) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const after = section.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    // Read every target before adding animation effects: measurements must see
    // the final natural layout, including persistent interleaved user messages.
    const rows = Array.from(body.children).filter((node): node is HTMLElement => node instanceof HTMLElement)
      .map(element => ({ element, rect: element.getBoundingClientRect() }));
    const oldRows = new Map(before.rows.map(row => [row.element, row]));
    const play = (element: HTMLElement, frames: Keyframe[]) => {
      const animation = element.animate(frames, options);
      animations.current.push(animation);
      return animation;
    };
    const bodyWasRemoved = getComputedStyle(body).display === "none";
    if (bodyWasRemoved && before.rows.length) {
      // Paint departing rows outside layout until the section reaches its final
      // height. This does not reintroduce the collapsed body's old 8px flex gap.
      const frame = { display: "flex", position: "absolute", top: `${before.bodyTop}px`,
        left: "0px", width: `${before.bodyWidth}px`, height: "0px" };
      play(body, [frame, frame]);
    }
    for (const row of rows) {
      const old = oldRows.get(row.element);
      if (old && row.rect.height === 0) {
        const frame = { display: "block", position: "absolute", width: `${old.rect.width}px`,
          height: `${old.rect.height}px`, left: "0px",
          top: `${old.rect.top - (bodyWasRemoved ? after.top + before.bodyTop : bodyRect.top)}px` };
        play(row.element, [{ ...frame, opacity: old.opacity }, { ...frame, opacity: 0 }]);
      } else if (row.rect.height > 0 && old) {
        const delta = old.rect.top - row.rect.top;
        if (Math.abs(delta) > 0.5) play(row.element, [
          { transform: `translateY(${delta}px)` }, { transform: "translateY(0px)" },
        ]);
      } else if (row.rect.height > 0) {
        play(row.element, [{ opacity: 0 }, { opacity: 1 }]);
      }
    }
    const resize = play(section, [
      { height: `${before.height}px`, overflow: "clip", position: "relative" },
      { height: `${after.height}px`, overflow: "clip", position: "relative" },
    ]);
    void resize.finished.then(() => {
      if (animations.current.includes(resize)) cancel();
    }, () => { /* Reversal/unmount deliberately cancels this animation. */ });
    return cancel;
  }, [open, cancel]);

  useLayoutEffect(() => () => { pending.current = null; cancel(); }, [cancel]);
  return { ref, prepare };
}
