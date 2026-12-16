import { createContext, useEffect, useSyncExternalStore } from "react";
import { api } from "./api";

export const AssistantPresentationContext = createContext(false);

type AssistantSnapshotLike = {
  primarySessionId?: string | null;
  sessions?: readonly { sessionId: string }[];
} | null | undefined;

let knownAssistantIds: ReadonlySet<string> = new Set();
let hasLoadedSnapshot = false;
let inflightRefresh: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Seed a controller-verified assistant ID synchronously before navigation so frame 0 never flashes ordinary chrome. */
export function rememberAssistantSessionId(sessionId?: string | null): void {
  const id = sessionId?.trim();
  if (!id || knownAssistantIds.has(id)) return;
  const next = new Set(knownAssistantIds);
  next.add(id);
  knownAssistantIds = next;
  notify();
}

/** Replace the cached assistant identity set from an authoritative controller snapshot. */
export function syncAssistantSessionIds(snapshot: AssistantSnapshotLike): ReadonlySet<string> {
  const next = new Set<string>();
  if (snapshot?.primarySessionId) next.add(snapshot.primarySessionId);
  for (const item of snapshot?.sessions ?? []) {
    if (item.sessionId) next.add(item.sessionId);
  }
  hasLoadedSnapshot = true;
  const changed = next.size !== knownAssistantIds.size || [...next].some(id => !knownAssistantIds.has(id));
  if (changed) {
    knownAssistantIds = next;
    notify();
  }
  return knownAssistantIds;
}

/** Synchronous check against the controller-verified assistant session cache. */
export function isKnownAssistantSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && knownAssistantIds.has(sessionId));
}

/** Reset cache for isolated unit tests. */
export function resetAssistantPresentationCache(): void {
  knownAssistantIds = new Set();
  hasLoadedSnapshot = false;
  inflightRefresh = null;
  notify();
}

export function refreshAssistantSessionIds(): Promise<void> {
  if (typeof api.assistantSnapshot !== "function") return Promise.resolve();
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = api.assistantSnapshot()
    .then(snapshot => { syncAssistantSessionIds(snapshot); })
    .catch(() => {})
    .finally(() => { inflightRefresh = null; });
  return inflightRefresh;
}

/** Identity comes only from the durable controller, never a display title. */
export function useAssistantPresentation(sessionId?: string) {
  const ids = useSyncExternalStore(subscribe, () => knownAssistantIds, () => knownAssistantIds);
  useEffect(() => {
    if (!sessionId) return;
    if (!hasLoadedSnapshot || !knownAssistantIds.has(sessionId)) {
      void refreshAssistantSessionIds();
    }
  }, [sessionId]);
  return Boolean(sessionId && ids.has(sessionId));
}
