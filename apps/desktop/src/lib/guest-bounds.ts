/**
 * Native guest geometry for the work panel.
 *
 * A plugin view (including the embedded browser) is a main-process
 * `WebContentsView`, which Electron composites above renderer content. z-index
 * has no effect on it, so any DOM control that overlaps the guest can never
 * receive a click. Maximizing the dock exposed exactly that: the floating
 * `window-chrome-row` (restore, collapse, window buttons) sits at the top of the
 * window, the guest covered it, and the app looked frozen with no way back.
 *
 * Pulling the guest below the chrome row keeps those controls live. This module
 * is pure so the geometry can be asserted without a real view.
 */

export type GuestBounds = { x: number; y: number; width: number; height: number };

export type GuestSurfaceInput = {
  /** Measured placeholder rect of the plugin surface. */
  rect: { x: number; y: number; width: number; height: number };
  /** Height of the overlapping shell chrome row, 0 when it does not overlap. */
  chromeHeight: number;
};

/** Bounds to apply to the native guest view. */
export function guestBounds({ rect, chromeHeight }: GuestSurfaceInput): GuestBounds {
  const inset = Number.isFinite(chromeHeight) ? Math.max(0, chromeHeight) : 0;
  // Never hand a negative height to the main process: a guest clamped to zero
  // height is a blank panel, and a negative one throws.
  const height = Math.max(0, rect.height - inset);
  return {
    x: rect.x,
    y: rect.y + inset,
    width: Math.max(0, rect.width),
    height,
  };
}
