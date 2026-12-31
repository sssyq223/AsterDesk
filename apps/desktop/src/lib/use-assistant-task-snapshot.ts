import { useEffect, useRef, useState } from "react";
import type { AssistantSnapshot } from "@asterdesk/shared";
import { api } from "./api";

/** UI-only reconciliation. Never wakes a model or automatically approves work. */
export function useAssistantTaskSnapshot() {
  const [snapshot, setSnapshot] = useState<AssistantSnapshot>();
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const busyRef = useRef(false);
  const revision = useRef(0);
  const mounted = useRef(false);
  const refreshRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    mounted.current = true;
    let disposed = false, reading = false, dirty = false;
    const refresh = async () => {
      dirty = true;
      if (reading || busyRef.current || disposed) return;
      reading = true; dirty = false;
      const version = revision.current;
      try {
        const next = await api.assistantSnapshot();
        if (!disposed && version === revision.current) { setSnapshot(next); setReadError(""); }
      } catch (error) {
        if (!disposed && version === revision.current) setReadError(String(error));
      } finally {
        reading = false;
        if (!disposed && dirty && !busyRef.current) void refresh();
      }
    };
    refreshRef.current = () => { void refresh(); };
    const off = api.onAssistantTasksChanged(() => { void refresh(); });
    const focus = () => { void refresh(); };
    window.addEventListener("focus", focus);
    // Recover from missed notifications; no model calls and no scheduler ownership here.
    const timer = setInterval(focus, 30000);
    void refresh();
    return () => {
      disposed = true; mounted.current = false; off(); clearInterval(timer);
      window.removeEventListener("focus", focus); refreshRef.current = () => undefined;
    };
  }, []);
  async function mutate(operation: () => Promise<AssistantSnapshot>) {
    if (busyRef.current) return false;
    busyRef.current = true; revision.current++; setBusy(true); setActionError("");
    try {
      const next = await operation();
      if (mounted.current) { setSnapshot(next); setReadError(""); }
      return true;
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      busyRef.current = false;
      if (mounted.current) { setBusy(false); refreshRef.current(); }
    }
  }
  // A failed read invalidates cached rows; an unrelated task action error does not.
  const reminderPolicySource = readError || snapshot?.available === false ? null : snapshot?.reminders;
  return { snapshot, reminderPolicySource, busy, error: actionError || readError, mutate, refresh: () => refreshRef.current() };
}
