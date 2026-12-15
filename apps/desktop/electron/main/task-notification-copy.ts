import type { AppNotification } from "@asterdesk/shared";
import { catalogs, resolveLocale } from "@asterdesk/i18n";
import type { NativeNotice } from "./native-notification-delivery";

/** Format from shipped catalogs in Main; never expose internal failure codes. */
export function taskNotificationNotice(notification: AppNotification, locale: string): NativeNotice | null {
  if (notification.assistantReply || notification.readAt || !["task.completed", "task.failed"].includes(notification.kind)) return null;
  const catalog = catalogs[resolveLocale(locale)];
  const labels = catalog.notifications;
  let title = notification.kind === "task.failed" ? labels.failedTitle : labels.completedTitle;
  let body = notification.kind === "task.failed" ? labels.failedBody : labels.completedBody;
  if (notification.assistantReport) {
    title = labels.assistantReport;
    body = labels.assistantReportBody;
  } else if (notification.kind === "task.failed") {
    const code = notification.errorCode;
    const description = code && /^[A-Z][A-Z0-9_]*$/.test(code)
      ? (catalog.errors as Record<string, unknown>)[code] : undefined;
    if (typeof description === "string") body = `${description} ${labels.openDetails}`;
  }
  return {
    id: notification.id, sessionId: notification.sessionId, kind: "task",
    title: title.replace(/\{\{sessionTitle\}\}/g, () => notification.sessionTitle), body,
  };
}
