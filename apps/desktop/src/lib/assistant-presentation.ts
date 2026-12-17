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
let identityRevision = 0;
let refreshRequested = false;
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
  identityRevision += 1;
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
  identityRevision += 1;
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
  identityRevision += 1;
  refreshRequested = false;
  notify();
}

/** Invalidate an older request and coalesce changes into a fresh controller snapshot. */
export function invalidateAssistantSessionIds(): Promise<void> {
  identityRevision += 1;
  refreshRequested = true;
  return refreshAssistantSessionIds();
}

export function refreshAssistantSessionIds(): Promise<void> {
  if (typeof api.assistantSnapshot !== "function") return Promise.resolve();
  if (inflightRefresh) return inflightRefresh;
  refreshRequested = false;
  const revision = identityRevision;
  const refresh = api.assistantSnapshot()
    .then(snapshot => {
      // Verified opens, restarts, resets and invalidations take precedence over older reads.
      if (revision === identityRevision) syncAssistantSessionIds(snapshot);
    })
    .catch(() => { /* Best-effort presentation lookup retains the last verified identity. */ })
    .finally(() => {
      if (inflightRefresh !== refresh) return;
      inflightRefresh = null;
      if (refreshRequested) return refreshAssistantSessionIds();
    });
  inflightRefresh = refresh;
  return refresh;
}

/** Sidebar filtering and transcript chrome subscribe to the same verified identities. */
export function useAssistantSessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => knownAssistantIds, () => knownAssistantIds);
}

/** Identity comes only from the durable controller, never a display title. */
export function useAssistantPresentation(sessionId?: string) {
  const ids = useAssistantSessionIds();
  useEffect(() => {
    if (!sessionId) return;
    if (!hasLoadedSnapshot || !knownAssistantIds.has(sessionId)) {
      void refreshAssistantSessionIds();
    }
  }, [sessionId]);
  return Boolean(sessionId && ids.has(sessionId));
}
