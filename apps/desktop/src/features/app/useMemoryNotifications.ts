import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

/** A durable inbox is the fallback even when the OS suppresses native banners. */
export function useMemoryNotifications(): void {
  const { t } = useTranslation();
  const notifications = useAppStore((state) => state.notifications);
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const page = useAppStore((state) => state.page);
  const selectingSessionId = useAppStore((state) => state.selectingSessionId);
  const announced = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    let loading = false;
    let queued = false;
    const refresh = async () => {
      if (loading) { queued = true; return; }
      loading = true;
      try { await useAppStore.getState().refreshNotifications(); }
      catch { /* Reconcile on the next event/focus, without interrupting work. */ }
      finally { loading = false; if (active && queued) { queued = false; void refresh(); } }
    };
    const acknowledgeVisible = () => {
      if (!active) return;
      const state = useAppStore.getState();
      void Promise.all([
        state.acknowledgeVisibleSessionNotifications(),
        state.acknowledgeVisibleAssistantReports(),
      ]).catch(() => {
        console.warn("Visible notification acknowledgement failed");
      });
    };
    const onFocus = () => {
      acknowledgeVisible();
      void refresh().then(acknowledgeVisible);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    const off = api.onAgentEvent(({ event }) => {
      if (event.type !== "tool_end") return;
      // Only memory candidate results cause an immediate refresh. No transcript scan.
      let result: unknown = event.result;
      try {
        if (typeof result === "string") result = JSON.parse(result);
        if (result && typeof result === "object" && "details" in result) result = result.details;
        if (result && typeof result === "object" && "status" in result && result.status === "pending_confirmation") void refresh();
      } catch { /* The periodic reconciliation also covers legacy envelopes. */ }
    });
    void refresh().then(acknowledgeVisible);
    const timer = window.setInterval(onFocus, 30000);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      off();
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  useEffect(() => {
    void useAppStore.getState().acknowledgeVisibleSessionNotifications().catch(() => {
      console.warn("Visible notification acknowledgement failed");
    });
  }, [notifications, activeSessionId, page, selectingSessionId]);
  useEffect(() => {
    const fresh = notifications.filter((item) => item.kind === "memory.pending" && !item.readAt && !announced.current.has(item.id));
    if (!fresh.length) return;
    fresh.forEach((item) => announced.current.add(item.id));
    const title = t("chat.memoryTool.pending", { scope: t("chat.memoryTool.scope.global") });
    const body = t("chat.memoryTool.notificationBody");
    useAppStore.getState().showToast(title + " · " + body);
    // One native banner per refresh batch, without exposing preference content.
    const item = fresh[0];
    void api.showNativeNotification({ id: item.id, sessionId: item.sessionId, kind: "interactive", title, body }).catch(() => undefined);
  }, [notifications, t]);
}
