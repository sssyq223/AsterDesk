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
  once(event: string, listener: () => void): unknown;
  show(): void;
  close(): void;
};

/** Main-owned delivery: no renderer round trip, focus dependency, or UI lifetime. */
export function createNativeNotificationDelivery(deps: {
  supported(): boolean;
  allowed(notice: NativeNotice): boolean;
  create(options: { id: string; title: string; body: string; silent: boolean }): NativeHandle;
  activate(notice: NativeNotice): void | Promise<void>;
  log(event: string, data: { id: string; kind: string; reason?: string }): void;
  timeoutMs?: number;
  prepareSound?: () => Promise<PreparedNotificationSound>;
}) {
  const retained = new Map<NativeHandle, { notice: NativeNotice; dismiss: () => void }>();
  const deliveries = new Map<string, Promise<DeliveryResult>>();
  const completed: string[] = [];
  const resolvedInteractiveIds = new Set<string>();

  function show(input: NativeNotice): Promise<DeliveryResult> {
    const notice = { ...input, title: input.title.trim().slice(0, 100), body: input.body.trim().slice(0, 240) };
    if (!notice.id || !notice.sessionId || !notice.title) return Promise.resolve({ shown: false, reason: "invalid-input" });
    if (notice.kind === "interactive" && resolvedInteractiveIds.has(notice.id)) return Promise.resolve({ shown: false, reason: "resolved-interactive-request" });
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
      // Request resolution and focus may change while profile settings load.
      if (notice.kind === "interactive" && resolvedInteractiveIds.has(notice.id)) {
        finish(false, "resolved-interactive-request");
        return;
      }
      if (!deps.allowed(notice)) { finish(false, "visible-interactive-request"); return; }
      let notification: NativeHandle | undefined;
      try {
        // Windows resolves header branding from the registered application.
        // Passing an icon here adds a separate image beside the message.
        notification = deps.create({ id: notice.id, title: notice.title, body: notice.body, silent: sound.silent });
        const handle = notification;
        let dismissed = false;
        const dismiss = () => {
          if (dismissed) return;
          dismissed = true;
          try {
            handle.close();
            retained.delete(handle);
            finish(false, "interactive-request-attended");
          } catch {
            dismissed = false;
            deps.log("notification.dismissal-failed", { id: notice.id, kind: notice.kind });
          }
        };
        retained.set(handle, { notice, dismiss });
        handle.once("show", () => {
          const firstAcknowledgement = !settled;
          finish(true);
          if (notice.kind === "interactive" && !deps.allowed(notice)) dismiss();
          if (firstAcknowledgement && !dismissed && sound.play) {
            const eligible = () => !dismissed && (notice.kind !== "interactive" || (!resolvedInteractiveIds.has(notice.id) && deps.allowed(notice)));
            void Promise.resolve().then(() => eligible() ? sound.play?.(eligible) : undefined).catch(() => {
              deps.log("notification.sound-failed", { id: notice.id, kind: notice.kind });
            });
          }
        });
        handle.once("failed", () => { retained.delete(handle); finish(false, "delivery-failed"); });
        handle.once("close", () => { retained.delete(handle); finish(false, "closed-before-show"); });
        handle.once("click", () => {
          if (dismissed) return;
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
        deps.log("notification.sound-failed", { id: notice.id, kind: notice.kind });
        create({ silent: true });
      });
    } else create({ silent: false });
    return promise;
  }
  return {
    show,
    dismissInteractive: (requestId: string) => {
      resolvedInteractiveIds.add(requestId);
      while (resolvedInteractiveIds.size > 512) resolvedInteractiveIds.delete(resolvedInteractiveIds.values().next().value!);
      for (const entry of retained.values()) {
        if (entry.notice.kind === "interactive" && entry.notice.id === requestId) entry.dismiss();
      }
    },
    dismissViewedInteractive: () => {
      for (const entry of retained.values()) {
        if (entry.notice.kind === "interactive" && !deps.allowed(entry.notice)) entry.dismiss();
      }
    },
  };
}
