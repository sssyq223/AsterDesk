import type { ComponentProps } from "react";
import type { QuestionCard } from "@asterdesk/chat-ui/transcript";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { AskQueues, PendingAsk } from "../lib/pending-asks";

type Draft = NonNullable<ComponentProps<typeof QuestionCard>["draft"]>;
type Entry = { generation: number; request: PendingAsk; shape: string; draft: Draft; resolving: boolean };
type Entries = ReadonlyMap<PendingAsk, Entry>;
type Source = Pick<StoreApi<{ pendingAsks: AskQueues }>, "getState" | "subscribe">;
const shape = (request: PendingAsk) => JSON.stringify([request.sessionId, request.requestId, request.toolCallId, request.questions]);
const initialDraft = (request: PendingAsk): Draft => ({
  index: 0, positions: {}, drafts: request.questions.map(() => ({
    values: [], customSelected: false, customText: "", skipped: false,
  })),
});

/** Bounded by live pending requests, never persisted. The source store owns the lifetime,
 * not a mounted card. Removing/replacing a request synchronously drops its answers. */
export function createAskDraftStore(source: Source) {
  const store = createStore<Entries>(() => new Map());
  let generation = 0;
  let queues: AskQueues | undefined;
  const reconcile = () => {
    const pendingAsks = source.getState().pendingAsks;
    if (pendingAsks === queues) return;
    queues = pendingAsks;
    const previous = store.getState();
    const next = new Map<PendingAsk, Entry>();
    for (const queue of Object.values(pendingAsks)) {
      for (const request of queue) {
        const old = previous.get(request), signature = shape(request);
        next.set(request, old?.shape === signature ? old : {
          generation: ++generation, request, shape: signature, draft: initialDraft(request), resolving: false,
        });
      }
    }
    if (next.size !== previous.size || [...next].some(([request, value]) => previous.get(request) !== value)) {
      store.setState(next, true);
    }
  };
  reconcile();
  const unsubscribe = source.subscribe(reconcile);
  const entry = (state: Entries, request: PendingAsk) => {
    const value = state.get(request);
    return value?.shape === shape(request) ? value : undefined;
  };
  const write = (request: PendingAsk, value: Entry) => {
    store.setState(new Map(store.getState()).set(request, value), true);
  };
  return {
    store, entry,
    update(request: PendingAsk, update: (previous: Draft) => Draft) {
      const current = entry(store.getState(), request);
      if (current && !current.resolving) write(request, { ...current, draft: update(current.draft) });
    },
    async submit(request: PendingAsk, resolve: () => Promise<void>) {
      const current = entry(store.getState(), request);
      if (!current || current.resolving) return;
      const pending = { ...current, resolving: true };
      write(request, pending);
      try {
        await resolve();
      } finally {
        // Failure unlocks the retained draft. Success/removal/replacement must never resurrect it.
        if (store.getState().get(request) === pending) write(request, { ...pending, resolving: false });
      }
    },
    dispose() { unsubscribe(); store.setState(new Map(), true); },
  };
}
