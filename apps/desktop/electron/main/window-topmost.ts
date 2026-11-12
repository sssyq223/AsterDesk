type PinnableWindow = {
  isDestroyed(): boolean;
  isAlwaysOnTop(): boolean;
  setAlwaysOnTop(value: boolean): void;
};

// User intent is distinct from the temporary macOS recovery pin.
const pinnedWindows = new WeakSet<PinnableWindow>();

export function isMainWindowPinned(window: PinnableWindow): boolean {
  return pinnedWindows.has(window);
}

export function toggleMainWindowPinned(window: PinnableWindow): boolean {
  if (window.isDestroyed()) throw new Error("main window unavailable");
  const pinned = !window.isAlwaysOnTop();
  window.setAlwaysOnTop(pinned);
  if (pinned) pinnedWindows.add(window);
  else pinnedWindows.delete(window);
  return pinned;
}
