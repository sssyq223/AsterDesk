import type { PreparedNotificationSound } from "./notification-sound";

export type NativeNotice = {
  id: string;
  sessionId: string;
  kind: "task" | "interactive";
  title: string;
  body: string;
};
export type DeliveryResult = { shown: boolean; reason?: string };
type NativeHandle = {
  once(event: string, listener: (...args: any[]) => void): unknown;
  show(): void;
};

/** Main-owned delivery: no renderer round trip, focus dependency, or UI lifetime. */
export function createNativeNotificationDelivery(deps: {
  supported(): boolean;
  allowed(notice: NativeNotice): boolean;
  create(options: { title: string; body: string; silent: boolean }): NativeHandle;
  activate(notice: NativeNotice): void | Promise<void>;
  log(event: string, data: { id: string; kind: string; reason?: string }): void;
  timeoutMs?: number;
  prepareSound?: () => Promise<PreparedNotificationSound>;
}) {
  const retained = new Set<NativeHandle>();
  const deliveries = new Map<string, Promise<DeliveryResult>>();
  const completed: string[] = [];

  function show(input: NativeNotice): Promise<DeliveryResult> {
    const notice = { ...input, title: input.title.trim().slice(0, 100), body: input.body.trim().slice(0, 240) };
    if (!notice.id || !notice.sessionId || !notice.title) return Promise.resolve({ shown: false, reason: "invalid-input" });
    if (!deps.supported()) return Promise.resolve({ shown: false, reason: "unsupported" });
    if (!deps.allowed(notice)) return Promise.resolve({ shown: false, reason: "visible-interactive-request" });
    const key = `${notice.kind}:${notice.id}`;
    const previous = deliveries.get(key);
    if (previous) return previous;

    // Store the promise before constructing/showing: native callbacks can fire
    // synchronously and another source can announce the same durable record.
    let resolve!: (result: DeliveryResult) => void;
    const promise = new Promise<DeliveryResult>(done => { resolve = done; });
    deliveries.set(key, promise);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (shown: boolean, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      completed.push(key);
      // Bounded process-local replay fence; no history re-announcement on boot.
      while (completed.length > 512) deliveries.delete(completed.shift()!);
      deps.log(shown ? "notification.shown" : "notification.unconfirmed", { id: notice.id, kind: notice.kind, reason });
      resolve({ shown, ...(reason ? { reason } : {}) });
    };
    const create = (sound: PreparedNotificationSound) => {
      // An interactive prompt may become visible while profile settings load.
      if (!deps.allowed(notice)) { finish(false, "visible-interactive-request"); return; }
      let notification: NativeHandle | undefined;
      try {
        // Windows already brands the header through the registered app identity.
        // An explicit icon adds a second large image beside the message.
        notification = deps.create({ title: notice.title, body: notice.body, silent: sound.silent });
        const handle = notification;
        retained.add(handle);
        handle.once("show", () => {
          if (settled) return;
          finish(true);
          if (sound.play) {
            void Promise.resolve().then(sound.play).catch(() => {
              deps.log("notification.sound-failed", { id: notice.id, kind: notice.kind });
            });
          }
        });
        handle.once("failed", () => { retained.delete(handle); finish(false, "delivery-failed"); });
        handle.once("close", () => { retained.delete(handle); finish(false, "closed-before-show"); });
        handle.once("click", () => {
          retained.delete(handle);
          finish(true);
          void Promise.resolve().then(() => deps.activate(notice)).catch(() => {
            deps.log("notification.activation-failed", { id: notice.id, kind: notice.kind });
          });
        });
        timer = setTimeout(() => {
          // Unconfirmed delivery must not retain native objects indefinitely.
          // Acknowledged notifications cancel this timer and remain actionable.
          retained.delete(handle);
          finish(false, "delivery-timeout");
        }, deps.timeoutMs ?? 5000);
        deps.log("notification.requested", { id: notice.id, kind: notice.kind });
        handle.show();
      } catch {
        if (notification) retained.delete(notification);
        finish(false, "show-threw");
      }
    };
    if (deps.prepareSound) {
      void deps.prepareSound().then(create, () => {
        // If settings cannot be read, avoid unexpectedly sounding a muted profile.
        deps.log("notification.sound-failed", { id: notice.id, kind: notice.kind });
        create({ silent: true });
      });
    } else create({ silent: false });
    return promise;
  }
  return { show };
}
