import { currentSwitchTrace, recordSwitchStage } from "./performance-diagnostics";

// Read-only, fixed script. No URL, DOM text, credentials, or page state leaves
// the guest. The bounded observer is reused across reveals and navigations.
export const BROWSER_SWITCH_PROBE = `(() => {
  const key = Symbol.for('asterdesk.switch-diagnostics');
  let state = window[key];
  if (!state) {
    state = window[key] = { tasks: [], installed: performance.now() };
    try {
      state.observer = new PerformanceObserver(list => {
        for (const task of list.getEntries()) state.tasks.push({ at: task.startTime, duration: task.duration });
        state.tasks = state.tasks.filter(task => performance.now() - task.at < 10000).slice(-64);
      });
      state.observer.observe({ type: 'longtask', buffered: false });
    } catch {}
  }
  const start = performance.now();
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const now = performance.now();
    const tasks = state.tasks.filter(task => now - task.at < 10000);
    const navigation = performance.getEntriesByType('navigation')[0];
    resolve({ guestFrameMs: now - start, guestNowMs: now,
      navigationStartMs: performance.timeOrigin,
      loadEndMs: navigation?.loadEventEnd || 0,
      guestLongTasks: tasks.length,
      guestLongTaskMaxMs: Math.max(0, ...tasks.map(task => task.duration)) });
  })));
})()`;

type Guest = HTMLElement & { executeJavaScript?: (script: string) => Promise<unknown> };
const busy = new WeakSet<Guest>();
const measured = new WeakMap<Guest, number>();

/** At most one probe per guest/switch, and one outstanding call per guest. */
export function probeBrowserSwitch(guest: Guest, guestId: number): void {
  const trace = currentSwitchTrace();
  if (!trace || !guest.executeJavaScript || busy.has(guest) || measured.get(guest) === trace.id) return;
  busy.add(guest);
  measured.set(guest, trace.id);
  const started = performance.now();
  recordSwitchStage(trace, "guest-probe-start", { guestId });
  void Promise.resolve().then(() => guest.executeJavaScript!(BROWSER_SWITCH_PROBE)).then(value => {
    const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const numbers: Record<string, number> = {};
    for (const key of ["guestFrameMs", "guestNowMs", "navigationStartMs", "loadEndMs", "guestLongTasks", "guestLongTaskMaxMs"]) {
      const number = data[key];
      if (typeof number === "number" && Number.isFinite(number) && number >= 0) numbers[key] = number;
    }
    recordSwitchStage(trace, "guest-probe-end", { ...numbers, guestId, ok: true, durationMs: performance.now() - started });
  }).catch(() => {
    measured.delete(guest);
    recordSwitchStage(trace, "guest-probe-end", { guestId, ok: false, durationMs: performance.now() - started });
  }).finally(() => busy.delete(guest));
}
