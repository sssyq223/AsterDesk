import type { AppNotification } from "@asterdesk/shared";

/**
 * The inbox popover surfaces only outcomes that need attention. Successful
 * completions stay in the durable record so the sidebar outcome badge and the
 * native system notification keep working, but listing every one of them
 * buried the failures under noise.
 */
export function inboxNotifications(
  notifications: AppNotification[],
): AppNotification[] {
  return notifications.filter(
    (notification) => notification.kind !== "task.completed" || Boolean(notification.assistantReport),
  );
}

export function inboxUnreadCount(notifications: AppNotification[]): number {
  return inboxNotifications(notifications).reduce(
    (count, notification) => count + (notification.readAt ? 0 : 1),
    0,
  );
}

/** Independent of selection, focus, running state, and transient outcome badges. */
export function unreadAssistantReports(
  notifications: AppNotification[],
  assistantSessionIds: ReadonlySet<string>,
): AppNotification[] {
  return notifications.filter((item) =>
    item.assistantReport && !item.readAt && assistantSessionIds.has(item.sessionId),
  );
}


/** Durable unread conversation replies and reports for the canonical assistant. */
export function unreadAssistantMessages(
  notifications: AppNotification[],
  assistantSessionIds: ReadonlySet<string>,
): AppNotification[] {
  return notifications.filter(item => !item.readAt && assistantSessionIds.has(item.sessionId) &&
    (item.assistantReply === true || Boolean(item.assistantReport)));
}
