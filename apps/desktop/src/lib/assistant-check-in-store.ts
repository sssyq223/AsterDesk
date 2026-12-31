import type { AssistantFollowUpSettings, AssistantFollowUpOperation, AssistantReminderCheckIn } from "@asterdesk/shared";
import type { api } from "./api";

type State = {
  entries: ReadonlyMap<string, AssistantReminderCheckIn>;
  pending: ReadonlySet<string>;
  failed: ReadonlyMap<string, number>;
  counts: ReadonlyMap<string, number>;
  unavailable: boolean;
  loaded: boolean;
};
const empty: State = { entries: new Map(), pending: new Set(), failed: new Map(), counts: new Map(), unavailable: false, loaded: false };

export function normalizeReminderKeyText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function reconcile(state: State, rows: readonly AssistantReminderCheckIn[]): State {
  const entries = new Map(rows.map(row => [row.messageId, row]));
  const counts = new Map<string, number>();
  for (const row of entries.values()) {
    if (!row.checked) continue;
    const key = normalizeReminderKeyText(row.text);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // A new authoritative revision supersedes a lost reply. Never resend the edit.
  const failed = new Map([...state.failed].filter(([id, revision]) => entries.get(id)?.revision === revision));
  return { ...state, entries, counts, failed, unavailable: false, loaded: true };
}

/** One subscription for every visible card. Serialize reads and edits; drop stale lifetimes. */
export function createCheckInStore(port: Pick<typeof api, "assistantCheckIn" | "onAssistantTasksChanged">) {
  const listeners = new Set<() => void>();
  let state = empty;
  let unsubscribe: (() => void) | undefined;
  let epoch = 0;
  let tail = Promise.resolve();
  let queued = false;
  function publish(next: State) {
    state = next;
    for (const notify of listeners) notify();
  }
  function refresh() {
    if (queued || !listeners.size) return tail;
    queued = true;
    const lifetime = epoch;
    tail = tail.then(async () => {
      if (lifetime !== epoch) return;
      queued = false;
      try {
        const { entries } = await port.assistantCheckIn({ action: "listReminderCheckIns" });
        if (lifetime === epoch) publish(reconcile(state, entries));
      } catch {
        if (lifetime === epoch) publish({ ...state, entries: empty.entries, counts: empty.counts, unavailable: true });
      }
    });
    return tail;
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      unsubscribe = port.onAssistantTasksChanged(refresh);
      void refresh();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        ++epoch;
        unsubscribe?.();
        unsubscribe = undefined;
        state = empty;
        queued = false;
        tail = Promise.resolve();
      }
    };
  }
  function submit(messageId: string, operation?: AssistantFollowUpOperation, settings?: AssistantFollowUpSettings) {
    if (state.unavailable) return refresh();
    const row = state.entries.get(messageId);
    if (!row || state.pending.has(messageId)
      || (settings && (operation !== "start" || !row.configurable))
      || (operation && (row.checked || row.skipped))
      || (operation === "skip" && row.skipped !== false)) return tail;
    const lifetime = epoch;
    const failed = new Map(state.failed);
    failed.delete(messageId);
    publish({ ...state, pending: new Set(state.pending).add(messageId), failed });
    tail = tail.then(async () => {
      if (lifetime !== epoch) return;
      try {
        const { entries } = await port.assistantCheckIn({
          ...(operation ? { action: "setReminderFollowUp" as const, operation, ...(settings ? { settings } : {}) }
            : { action: "setReminderCheckIn" as const, checked: !row.checked }),
          messageId,
          expectedRevision: row.revision, requestId: crypto.randomUUID(),
        });
        if (lifetime !== epoch) return;
        const pending = new Set(state.pending);
        pending.delete(messageId);
        publish(reconcile({ ...state, pending }, entries));
      } catch {
        if (lifetime !== epoch) return;
        const pending = new Set(state.pending);
        pending.delete(messageId);
        publish({ ...state, pending, failed: new Map(state.failed).set(messageId, row.revision) });
        void refresh();
      }
    });
    return tail;
  }
  const toggle = (messageId: string) => submit(messageId);
  const followUp = (messageId: string, operation: AssistantFollowUpOperation, settings?: AssistantFollowUpSettings) =>
    submit(messageId, operation, settings);
  return { subscribe, toggle, followUp, refresh, snapshot: () => state, serverSnapshot: () => empty };
}
