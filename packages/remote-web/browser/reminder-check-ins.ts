import { useEffect, useRef, useState } from "react";
import type { RemoteAssistantCommand, RemoteAssistantSnapshot } from "@asterdesk/shared";
import type { ChatAccess } from "./assistant-cards";

export function normalizeReminderKeyText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

type Entry = NonNullable<RemoteAssistantSnapshot["reminderCheckIns"]>[number] & { count: number };
type Operation = "check" | Extract<RemoteAssistantCommand, { action: "setReminderFollowUp" }>["operation"];
type CheckIns = {
  legacy: boolean;
  delivered: Map<string, Entry>;
  busy: boolean;
  update(messageId: string, operation: Operation): void;
};

// An extra delivery reuses the original occurrence. Never grant writes for an
// unsent alias, a legacy message ID or a bubble with a different reminder text.
export function verifiedOccurrence(checkIns: CheckIns, messageId: string, text: string, content: string) {
  const alias = /^assistant-followup:([12]):([a-zA-Z0-9-]+)$/.exec(messageId);
  const id = alias ? `assistant-reminder:${alias[2]}` : messageId;
  if (!/^assistant-reminder:[a-zA-Z0-9-]+$/.test(id)) return;
  const entry = checkIns.delivered.get(id);
  if (!entry || entry.text !== normalizeReminderKeyText(text)) return;
  if (alias) {
    const policy = entry.followUp;
    const reserved = policy?.skippedFirst ? alias[1] === "2" && policy.sent === 1 : (policy?.sent ?? 0) >= Number(alias[1]);
    if (!reserved || !/\n原定时间：\S/.test(content)) return;
  }
  return entry;
}

// Older snapshots omit skipped; only an explicit false grants this new action.
export function canSkipOccurrence(entry: Entry) {
  return entry.checked === false && entry.skipped === false;
}

export function canStartFollowUp(now: number) {
  return new Date(now).toDateString() === new Date(now + 120 * 60_000).toDateString();
}

export function canSnoozeFollowUp(entry: Entry, now: number) {
  const policy = entry.followUp;
  return policy?.status === "active" && policy.sent < 2 && now + 10 * 60_000 < policy.cutoffAt;
}

function project(snapshot: RemoteAssistantSnapshot, sessionId: string) {
  const delivered = new Map<string, Entry>();
  if (snapshot.reminderCheckIns === undefined) return { legacy: true, delivered };
  if (snapshot.primarySessionId !== sessionId || !Array.isArray(snapshot.reminderCheckIns)) {
    throw Error("Invalid assistant check-in snapshot");
  }
  const rows = new Map(snapshot.reminderCheckIns.map(row => [row.messageId, row]));
  const counts = new Map<string, number>();
  for (const row of rows.values()) {
    if (!row.checked) continue;
    const text = normalizeReminderKeyText(row.text);
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  // A reminder-looking reply alone is not a delivery. The host owns the ID and eligibility.
  for (const [id, row] of rows) {
    const text = normalizeReminderKeyText(row.text);
    delivered.set(id, { ...row, text, count: counts.get(text) ?? 0 });
  }
  return { legacy: false, delivered };
}

// One reader and one write lock for the whole transcript, not one poll per bubble.
// AssistantConversation is keyed by the connection/session selection.
export function useReminderCheckIns(access: ChatAccess | undefined, enabled: boolean) {
  const [data, setData] = useState<CheckIns>();
  const [error, setError] = useState("");
  const authoritative = useRef(false);
  const retry = useRef<() => void>(undefined);
  const selection = access?.selection;
  useEffect(() => {
    setData(undefined);
    setError("");
    if (!access || !enabled) return;
    const api = access;
    let disposed = false;
    let reading = false;
    let writing = false;
    let deferred = false;
    let generation = 0;
    let timer: number;
    const visible = () => !disposed && !document.hidden && document.body.dataset.view === "chat";
    function publish(snapshot: RemoteAssistantSnapshot) {
      const view = project(snapshot, api.sessionId);
      if (authoritative.current && view.legacy) throw Error("Missing reminder check-ins");
      authoritative.current = !view.legacy;
      setData({ ...view, busy: false, update: (id, op) => void update(view.delivered.get(id), op) });
      return view;
    }
    function schedule() {
      if (!visible() || writing || reading) return;
      if (deferred) void refresh();
      else timer = window.setTimeout(refresh, 30000);
    }
    async function refresh() {
      if (!visible()) return;
      if (writing || reading) { deferred = true; return; }
      window.clearTimeout(timer);
      deferred = false;
      reading = true;
      const version = generation;
      try {
        const snapshot = await api.snapshot();
        if (disposed || generation !== version) return;
        publish(snapshot);
        setError("");
      } catch {
        if (disposed || generation !== version) return;
        setData(undefined);
        setError("reminder.checkUnavailable");
      } finally {
        reading = false;
        schedule();
      }
    }
    async function update(entry: Entry | undefined, operation: Operation) {
      if (!entry || !visible() || writing) return;
      const { messageId, revision: expectedRevision, followUp } = entry;
      const checking = operation === "check";
      const conflictKey = checking ? "reminder.checkConflict" : "reminder.followConflict";
      if (operation === "skip") {
        if (!canSkipOccurrence(entry)) return;
      } else if (!checking) {
        if (entry.checked || entry.skipped || (operation === "start" ? !!followUp : followUp?.status !== "active")) return;
        // Revalidate after confirmation: the dialog can stay open past a deadline.
        if (operation === "start" && !canStartFollowUp(Date.now())) return setError("reminder.followLate");
        if (operation === "snooze" && !canSnoozeFollowUp(entry, Date.now())) return setError("reminder.followCutoff");
      }
      writing = true;
      generation++;
      window.clearTimeout(timer);
      setData(previous => previous && { ...previous, busy: true });
      setError("");
      try {
        const requestId = (checking ? "mobile-checkin-" : "mobile-followup-") + crypto.getRandomValues(new Uint32Array(4)).join("-");
        await api.command(checking
          ? { action: "setReminderCheckIn", messageId, checked: !entry.checked, expectedRevision, requestId }
          : { action: "setReminderFollowUp", messageId, operation, expectedRevision, requestId });
        if (disposed) return;
        const snapshot = await api.snapshot();
        if (disposed) return;
        const next = publish(snapshot).delivered.get(messageId);
        const applied = checking ? next?.checked === !entry.checked
          : operation === "skip" ? next?.skipped === true && !next.checked
          : !next?.skipped && next?.followUp?.status === (operation === "mute" ? "muted" : "active");
        if (!next || !applied || next.revision <= expectedRevision) setError(conflictKey);
      } catch (reason) {
        if (disposed) return;
        // A conflict or lost reply requires a fresh read, never a replay or a local toggle.
        const conflict = reason instanceof Error && "code" in reason && reason.code === "CONFLICT";
        try {
          const snapshot = await api.snapshot();
          if (disposed) return;
          publish(snapshot);
          setError(conflict ? conflictKey : checking ? "reminder.checkFailed" : "reminder.followFailed");
        } catch {
          if (disposed) return;
          setData(undefined);
          setError("reminder.checkUnavailable");
        }
      } finally {
        writing = false;
        schedule();
      }
    }
    retry.current = refresh;
    void refresh();
    const events = ["visibilitychange", "asterdesk:viewchange", "asterdesk:assistantchange"];
    for (const event of events) document.addEventListener(event, refresh);
    return () => {
      disposed = true;
      retry.current = undefined;
      window.clearTimeout(timer);
      for (const event of events) document.removeEventListener(event, refresh);
    };
  }, [selection, enabled]);
  return { data, error, refresh: () => retry.current?.() };
}
