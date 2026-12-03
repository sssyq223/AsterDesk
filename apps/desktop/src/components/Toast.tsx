import { useCallback, useEffect, useRef, useState, type AnimationEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useAppStore, type ToastItem, type ToastVariant } from "../stores/app-store";
import {
  IconCircleAlert,
  IconCircleCheck,
  IconClose,
  IconInfo,
  IconTriangleAlert,
} from "./icons";
import { TooltipButton } from "./ui";

const VARIANT_ICON: Record<ToastVariant, typeof IconInfo> = {
  info: IconInfo,
  success: IconCircleCheck,
  warning: IconTriangleAlert,
  error: IconCircleAlert,
};

function ToastCard({ item }: { item: ToastItem }) {
  const { t } = useTranslation();
  const dismissToast = useAppStore((s) => s.dismissToast);
  const [closing, setClosing] = useState(false);
  const [opening, setOpening] = useState(false);
  const openNotification = useAppStore((s) => s.openNotification);
  const showToast = useAppStore((s) => s.showToast);
  const reportRead = useAppStore((s) => item.notificationId
    ? Boolean(s.notifications.find((row) => row.id === item.notificationId)?.readAt)
    : false);
  const watchedSessionActive = useAppStore((s) =>
    item.watchSessionId
      ? Boolean(s.runningSessions?.[item.watchSessionId] || s.pendingPermissions?.[item.watchSessionId]?.length)
      : true,
  );
  // Hover pauses the auto-dismiss timer; remaining time survives re-hovers.
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  const beginClose = useCallback(() => setClosing(true), []);
  useEffect(() => { if (reportRead) beginClose(); }, [reportRead, beginClose]);
  useEffect(() => {
    if (item.watchSessionId && !watchedSessionActive) beginClose();
  }, [item.watchSessionId, watchedSessionActive, beginClose]);

  const pauseTimer = useCallback(() => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
    remainingRef.current -= Date.now() - startedAtRef.current;
  }, []);

  const resumeTimer = useCallback(() => {
    if (item.duration === 0 || closing) return;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(beginClose, Math.max(remainingRef.current, 0));
  }, [item.duration, closing, beginClose]);

  useEffect(() => {
    resumeTimer();
    return pauseTimer;
  }, [resumeTimer, pauseTimer]);

  const onAnimationEnd = (e: AnimationEvent<HTMLDivElement>) => {
    if (e.animationName === "toast-out") dismissToast(item.id);
  };

  const Icon = VARIANT_ICON[item.variant];
  const hasActions = Boolean(item.actions?.length);
  const dismissButton = (
    <TooltipButton
      type="button"
      className="toast-dismiss"
      tooltip={t("toast.dismiss")}
      ariaLabel={t("toast.dismiss")}
      onClick={beginClose}
    >
      <IconClose size={13} />
    </TooltipButton>
  );

  return (
    <div
      className={`toast ${item.variant}${hasActions ? " has-actions" : ""}${closing ? " closing" : ""}`}
      role={item.variant === "error" || item.variant === "warning" ? "alert" : "status"}
      onMouseEnter={pauseTimer}
      onMouseLeave={resumeTimer}
      onAnimationEnd={onAnimationEnd}
    >
      {hasActions ? (
        <>
          <div className="toast-head">
            <span className="toast-icon" aria-hidden>
              <Icon size={16} />
            </span>
            <span className="toast-message selectable">{item.message}</span>
            {dismissButton}
          </div>
          <div className="toast-actions-row">
            {item.actions!.map((action, index) => (
              <button
                key={`${action.label}-${index}`}
                type="button"
                className={index === 0 ? "toast-action-btn is-primary" : "toast-action-btn"}
                disabled={opening}
                onClick={async () => {
                  if (opening) return;
                  setOpening(true);
                  try {
                    await action.onClick();
                    beginClose();
                  } catch {
                    showToast(t("notifications.actionFailed"), { variant: "error" });
                  } finally {
                    setOpening(false);
                  }
                }}
              >
                {action.label}
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <span className="toast-icon" aria-hidden>
            <Icon size={16} />
          </span>
          <span className="toast-message selectable">{item.message}</span>
          {item.notificationId ? (
            <button type="button" className="toast-action" disabled={opening} onClick={async () => {
              if (opening) return;
              setOpening(true);
              try {
                await openNotification(item.notificationId!);
                // Superseded navigation leaves the report unread and the action available.
                const report = useAppStore.getState().notifications.find((row) => row.id === item.notificationId);
                if (!report || report.readAt) beginClose();
              } catch {
                showToast(t("notifications.actionFailed"), { variant: "error" });
              } finally { setOpening(false); }
            }}>{t("notifications.viewReport")}</button>
          ) : null}
          {dismissButton}
        </>
      )}
    </div>
  );
}

/** Escape shell isolation so z-toast also sits above body-owned DOM guests. */
export function ToastHost() {
  const toasts = useAppStore((s) => s.toasts);
  return createPortal(
    <div className="toast-viewport" aria-live="polite">
      {toasts.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </div>,
    document.body,
  );
}
