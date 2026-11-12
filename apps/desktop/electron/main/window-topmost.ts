type WindowLayer = "floating" | "screen-saver";

type PinnableWindow = {
  isDestroyed(): boolean;
  isAlwaysOnTop(): boolean;
  setAlwaysOnTop(value: boolean, level?: WindowLayer): void;
  /**
   * Re-raises the window inside its current layer. Windows drops a window to
   * the bottom of the normal band when its topmost bit is cleared, so removing
   * a pin has to hand the Z-order back explicitly — otherwise the window stays
   * focused but renders behind every other app.
   */
  moveTop?(): void;
  isMinimized?(): boolean;
  restore?(): void;
  focus?(): void;
};

// User intent is distinct from the temporary macOS recovery pin.
const pinnedWindows = new WeakSet<PinnableWindow>();

/**
 * Layer used while pinned. `screen-saver` is the highest level Electron
 * exposes, so a pinned window also clears full-screen and other topmost
 * windows; macOS only knows `floating` and keeps its existing behaviour.
 */
function pinnedLayer(platform: NodeJS.Platform = process.platform): WindowLayer {
  return platform === "win32" ? "screen-saver" : "floating";
}

export function isMainWindowPinned(window: PinnableWindow): boolean {
  return pinnedWindows.has(window);
}

/**
 * Raises the window inside the normal (non-topmost) band without stealing
 * focus. Used both when a pin is released and when a caller re-applies a
 * remembered `false`, so neither path can leave the window stranded at the
 * bottom of the Z-order.
 */
function raiseWithinNormalBand(window: PinnableWindow): void {
  if (window.isMinimized?.()) window.restore?.();
  window.moveTop?.();
  window.focus?.();
}

export function toggleMainWindowPinned(window: PinnableWindow): boolean {
  if (window.isDestroyed()) throw new Error("main window unavailable");
  const pinned = !window.isAlwaysOnTop();
  if (pinned) {
    window.setAlwaysOnTop(true, pinnedLayer());
    pinnedWindows.add(window);
    raiseWithinNormalBand(window);
  } else {
    // Clear the level explicitly: passing only `false` after a level-qualified
    // call can leave the window in an intermediate layer on Windows.
    window.setAlwaysOnTop(false);
    pinnedWindows.delete(window);
    raiseWithinNormalBand(window);
  }
  return pinned;
}

/**
 * Re-applies the remembered pin, if any. Callers that used to write
 * `setAlwaysOnTop(false)` unconditionally go through here so an explicit user
 * pin survives a recovery pass while an unpinned window is still explicitly
 * returned to the normal band instead of being left behind.
 */
export function applyMainWindowPinned(window: PinnableWindow): void {
  if (window.isDestroyed()) return;
  if (pinnedWindows.has(window)) {
    window.setAlwaysOnTop(true, pinnedLayer());
    return;
  }
  window.setAlwaysOnTop(false);
  raiseWithinNormalBand(window);
}
