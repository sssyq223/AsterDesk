/** The isolated preload is the only producer of panel gesture metadata. */
// Result events are not activation: requestSubmit() can emit trusted submit.
// Only the original activating input may mint authority.
export const PLUGIN_USER_GESTURE_EVENTS = [
  "click", "keydown", "mousedown", "pointerdown", "pointerup", "touchend",
] as const;

export function createPluginUserGestureState(scheduleReset: (reset: () => void) => void) {
  let active = false;
  return {
    observe(event: { isTrusted?: unknown; type?: unknown; key?: unknown; pointerType?: unknown }) {
      if (event.isTrusted !== true || !PLUGIN_USER_GESTURE_EVENTS.some(type => type === event.type)) return;
      if (event.type === "keydown" && event.key === "Escape") return;
      if (event.type === "pointerdown" && event.pointerType !== "mouse") return;
      if (event.type === "pointerup" && event.pointerType !== "touch" && event.pointerType !== "pen") return;
      if (active) return;
      active = true;
      scheduleReset(() => { active = false; });
    },
    active: () => active,
  };
}

/** Separate IPC metadata, never a field read from the plugin's payload. */
export function panelUserGesture(metadata: unknown, senderIsMainFrame: boolean): boolean {
  return senderIsMainFrame && metadata !== null && typeof metadata === "object" &&
    !Array.isArray(metadata) && (metadata as Record<string, unknown>).userGesture === true;
}
