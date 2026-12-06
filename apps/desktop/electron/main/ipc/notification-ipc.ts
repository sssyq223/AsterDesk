import { IPC } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";
import type { NativeNotice, DeliveryResult } from "../native-notification-delivery";
import type { IpcRegistrar } from "./types";

export type NotificationIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  setViewingSessionId: (sessionId: string | null) => void;
  refreshTaskbarBadge?: () => void | Promise<void>;
  showNativeNotification: (notice: NativeNotice) => Promise<DeliveryResult>;
};

/** Register durable notification queries and native notification actions. */
export function registerNotificationIpc({
  registrar,
  getHost,
  setViewingSessionId,
  refreshTaskbarBadge,
  showNativeNotification,
}: NotificationIpcDependencies): void {
  const { handle } = registrar;

  handle(
    IPC.invoke.notificationList,
    async (input: { unreadOnly?: boolean; limit?: number } = {}) => {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      const result = await host.call("notification.list", input);
      void refreshTaskbarBadge?.();
      return result;
    },
  );

  handle(IPC.invoke.notificationMarkRead, async (input: { id?: string } = {}) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = await host.call("notification.markRead", input);
    void refreshTaskbarBadge?.();
    return result;
  });

  handle(IPC.invoke.notificationMarkAllRead, async () => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = await host.call("notification.markAllRead");
    void refreshTaskbarBadge?.();
    return result;
  });

  handle(IPC.invoke.notificationClear, async () => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = await host.call("notification.clear");
    void refreshTaskbarBadge?.();
    return result;
  });

  handle(
    IPC.invoke.notificationSetViewingSession,
    async (input: { sessionId?: unknown } = {}) => {
      const sessionId =
        typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      setViewingSessionId(sessionId || null);
      void refreshTaskbarBadge?.();
      return { ok: true };
    },
  );

  handle(
    IPC.invoke.notificationShowNative,
    async (input: {
      id?: string;
      sessionId?: string;
      kind?: "task" | "interactive";
      title?: string;
      body?: string;
    } = {}) => {
      const id = String(input.id ?? "");
      const sessionId = String(input.sessionId ?? "");
      const kind = input.kind === "interactive" ? "interactive" : "task";
      const title = String(input.title ?? "").trim().slice(0, 100);
      const body = String(input.body ?? "").trim().slice(0, 240);
      if (!id || !sessionId || !title) return { shown: false };

      return showNativeNotification({ id, sessionId, kind, title, body });
    },
  );
}
