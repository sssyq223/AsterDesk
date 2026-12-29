import type { ExpertConfirmationCard } from "@asterdesk/shared";
import { useMemo, useSyncExternalStore } from "react";
import { api } from "../../lib/api";

type Snapshot = {
  card: ExpertConfirmationCard | null;
  busy?: boolean;
  error?: "read" | "write";
};
type Reply = { actionId: string; note?: string };

// Only outstanding IPC operations survive a composer remount, never notes or cards.
const submissions = new Map<string, Promise<{ ok: true }>>();

/** One live projection per mounted local Agent composer. Pushes supersede reads. */
function confirmationProjection(sessionId: string | null) {
  let state: Snapshot = { card: null };
  let notify: (() => void) | undefined;
  let generation = 0;
  const publish = (next: Snapshot) => {
    state = next;
    notify?.();
  };
  const key = (card: ExpertConfirmationCard) => JSON.stringify([sessionId, card.confirmationId, card.status]);

  function watch(card: ExpertConfirmationCard, operation: Promise<{ ok: true }>) {
    const ticket = ++generation;
    publish({ card, busy: true });
    void operation.then(() => {
      if (ticket === generation) publish({ card: null });
    }, () => {
      // It may have expired, been stopped or been replaced in another window.
      if (ticket === generation) void read(true);
    });
  }

  function receive(card: ExpertConfirmationCard | null, failedWrite = false) {
    if (card && card.sessionId !== sessionId) return;
    // Stop can publish an interruption just before its database write lands.
    if (state.card?.status === "interrupted" && card?.status === "pending" &&
      state.card.confirmationId === card.confirmationId) card = state.card;
    ++generation;
    const operation = card && submissions.get(key(card));
    if (card && operation) return watch(card, operation);
    const sameCard = card && state.card && key(card) === key(state.card);
    publish({ card, error: failedWrite && sameCard ? "write" : undefined });
  }

  async function read(failedWrite = false) {
    if (!sessionId || !notify || (state.busy && !failedWrite)) return;
    const ticket = ++generation;
    try {
      const { card } = await api.getExpertConfirmation(sessionId);
      if (ticket !== generation) return;
      if (card && card.sessionId !== sessionId) throw new Error("Mismatched expert confirmation session");
      receive(card, failedWrite);
    } catch {
      if (ticket === generation) publish({ card: state.card, error: "read" });
    }
  }
  const refresh = () => { void read(); };
  return {
    subscribe(listener: () => void) {
      if (!sessionId) return () => {};
      notify = listener;
      const off = api.onExpertConfirmationChanged(event => {
        if (event.sessionId === sessionId) receive(event.card);
      });
      window.addEventListener("focus", refresh);
      refresh();
      return () => {
        ++generation;
        notify = undefined;
        off();
        window.removeEventListener("focus", refresh);
      };
    },
    snapshot: () => state,
    isPending: () => state.card?.status === "pending",
    refresh,
    submit(card: ExpertConfirmationCard, reply?: Reply) {
      if (!sessionId || !notify || state.card !== card || state.error === "read" || state.busy) return;
      if ((card.status === "pending") !== Boolean(reply)) return;
      const id = key(card);
      const existing = submissions.get(id);
      if (existing) return watch(card, existing);
      const target = { sessionId, confirmationId: card.confirmationId };
      const operation = (reply ? api.resolveExpertConfirmation({ ...target, ...reply })
        : api.dismissExpertConfirmation(target)).finally(() => submissions.delete(id));
      submissions.set(id, operation);
      watch(card, operation);
    },
  };
}

export function useExpertConfirmation(sessionId: string | null) {
  const projection = useMemo(() => confirmationProjection(sessionId), [sessionId]);
  const snapshot = useSyncExternalStore(projection.subscribe, projection.snapshot);
  return { ...snapshot, submit: projection.submit, refresh: projection.refresh, isPending: projection.isPending };
}
