import { Notification as SystemNotification } from "electron";
import { createNativeNotificationDelivery } from "./native-notification-delivery";
import { shouldShowNativeNotification } from "./notification-policy";
import { createTaskbarBadgeRefresher, type TaskbarBadgeRefresherDependencies } from "./taskbar-badge";

/** Main owns native attention across renderer reloads and request resolution. */
export function createDesktopNotifications(deps: {
  getWindow: TaskbarBadgeRefresherDependencies["getWindow"];
  getHost: TaskbarBadgeRefresherDependencies["getHost"];
  getViewingSessionId: () => string | null;
  activate: Parameters<typeof createNativeNotificationDelivery>[0]["activate"];
  log: Parameters<typeof createNativeNotificationDelivery>[0]["log"];
  onBadgeError: NonNullable<TaskbarBadgeRefresherDependencies["onError"]>;
  prepareSound?: Parameters<typeof createNativeNotificationDelivery>[0]["prepareSound"];
  createNotification?: Parameters<typeof createNativeNotificationDelivery>[0]["create"];
}) {
  const nativeNotifications = createNativeNotificationDelivery({
    prepareSound: deps.prepareSound,
    supported: () => SystemNotification.isSupported(),
    create: deps.createNotification ?? (options => new SystemNotification(options)),
    allowed: notice => {
      const mainWindow = deps.getWindow();
      return shouldShowNativeNotification({
        ...notice, viewingSessionId: deps.getViewingSessionId(),
        windowVisible: !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible(),
        windowFocused: !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused(),
      });
    },
    activate: deps.activate,
    log: deps.log,
  });
  const refreshTaskbarBadge = createTaskbarBadgeRefresher({
    getWindow: deps.getWindow, getHost: deps.getHost, onError: deps.onBadgeError,
    onFocus: () => nativeNotifications.dismissViewedInteractive(),
  });
  return { nativeNotifications, refreshTaskbarBadge };
}
