/** A correlated child call may pause its remaining budget for one admitted
 * host-owned trial, never renew it or extend unrelated calls. */
export function createThemeCallDeadline(timeoutMs: number, timeout: () => void) {
  const controller = new AbortController();
  let remaining = timeoutMs;
  let expires = Date.now() + remaining;
  let timer = setTimeout(timeout, remaining);
  let suspended = false;
  return {
    signal: controller.signal,
    suspendOnce(): (() => void) | undefined {
      controller.signal.throwIfAborted();
      if (suspended) return undefined;
      remaining = Math.max(0, expires - Date.now());
      if (!remaining) {
        timeout();
        controller.signal.throwIfAborted();
        return undefined;
      }
      suspended = true;
      clearTimeout(timer);
      let resumed = false;
      return () => {
        if (resumed || controller.signal.aborted) return;
        resumed = true;
        expires = Date.now() + remaining;
        timer = setTimeout(timeout, remaining);
      };
    },
    dispose(reason: Error) {
      clearTimeout(timer);
      controller.abort(reason);
    },
  };
}
