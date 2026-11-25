import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { useAppStore } from "../../../stores/app-store";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { Button, portalOverlay } from "../../../components/ui";

type Target = { sessionId: string; messageId: string; role: UiMessage["role"] };
type State = ReturnType<typeof useAppStore.getState>;

function available(state: State, target: Target) {
  return state.activeSessionId === target.sessionId
    && !state.isRunning && !state.runningSessions[target.sessionId]
    && !target.sessionId.startsWith("native-pi:")
    && !state.sessions.find(session => session.id === target.sessionId)?.readOnlyReason
    && state.messages.some(message => message.id === target.messageId
      && message.role === target.role);
}

export function useMessageDeleteConfirmation(message: UiMessage, blocked: boolean) {
  const sessionId = useAppStore(state => state.activeSessionId);
  const [target, setTarget] = useState<Target | null>(null);
  const request = () => {
    if (blocked || !sessionId) return;
    const next = { sessionId, messageId: message.id, role: message.role };
    if (available(useAppStore.getState(), next)) setTarget(next);
  };
  useEffect(() => {
    if (blocked || target?.sessionId !== sessionId || target?.messageId !== message.id) setTarget(null);
  }, [blocked, sessionId, message.id, target]);
  return {
    request,
    dialog: target && !blocked && target.sessionId === sessionId && target.messageId === message.id
      ? <MessageDeleteDialog target={target} onClose={() => setTarget(null)} /> : null,
  };
}

function MessageDeleteDialog({ target, onClose }: { target: Target; onClose: () => void }) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const inFlight = useRef(false);
  const dismissed = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    dismissed.current = false;
    // Invalidate synchronously, even if a switch away and back is batched.
    const check = () => {
      if (!available(useAppStore.getState(), target)) {
        dismissed.current = true;
        closeRef.current();
      }
    };
    const unsubscribe = useAppStore.subscribe(check);
    check();
    return () => {
      dismissed.current = true;
      unsubscribe();
      document.body.style.overflow = previousOverflow;
      if (previous?.isConnected) previous.focus();
    };
  }, [target]);

  const close = () => {
    if (inFlight.current) return;
    dismissed.current = true;
    onClose();
  };
  const confirm = async () => {
    if (inFlight.current || dismissed.current) return;
    const state = useAppStore.getState();
    if (!available(state, target)) { close(); return; }
    inFlight.current = true;
    // Keep keyboard focus inside the dialog when both action buttons disable.
    ref.current?.focus();
    setBusy(true);
    setError(null);
    try {
      // No await between the identity guard and the store's synchronous session
      // capture. The store owns error reporting and refreshing durable history.
      await state.deleteMessage(target.messageId);
      const failure = useAppStore.getState().error;
      if (failure) setError(failure);
      else if (!dismissed.current) {
        dismissed.current = true;
        onClose();
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return portalOverlay(
    <div className="overlay" onClick={close} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
      <section ref={ref} className="dialog session-rename-dialog message-delete-dialog"
        role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`} aria-busy={busy || undefined} tabIndex={-1}
        onClick={event => event.stopPropagation()} onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
          if (event.key === "Tab") {
            const buttons = ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
            if (!buttons?.length) { event.preventDefault(); return; }
            const first = buttons[0], last = buttons[buttons.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {
              event.preventDefault(); last.focus();
            } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === ref.current)) {
              event.preventDefault(); first.focus();
            }
          }
        }}>
        <h2 id={`${id}-title`} className="session-rename-dialog-title">{t("chat.deleteMessage")}</h2>
        <p id={`${id}-description`} className="session-rename-dialog-description">
          {t(target.role === "user" ? "chat.deleteUserMessageDescription" : "chat.deleteMessageDescription")}
        </p>
        {error && <p role="alert" className="session-rename-dialog-description">{error}</p>}
        <div className="session-rename-dialog-actions">
          <Button type="button" variant="ghost" className="message-delete-cancel" disabled={busy} onClick={close}>
            {t("common.cancel")}
          </Button>
          <Button type="button" variant="primary" className="message-delete-confirm" disabled={busy} onClick={() => void confirm()}>
            {busy ? t("common.deleting") : t("chat.deleteMessageConfirm")}
          </Button>
        </div>
      </section>
    </div>,
  );
}
