type Session = {
  id: string;
  createdAt: string;
  updatedAt: string;
  lastTurnStartedAt?: string;
};
type Anchor = { createdAt: string; time: string; turnStartedAt?: string };
type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
const STORAGE_KEY = "asterdesk.mobile.sessionOrder.v1";
const MAX_ANCHORS = 2000;
const validTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/** Activity changes never affect recency; only a new execution turn does. */
export class SessionOrder {
  private readonly anchors = new Map<string, Anchor>();

  constructor(private readonly storage?: Storage) {
    try {
      const entries: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) || "[]");
      if (Array.isArray(entries)) for (const entry of entries.slice(-MAX_ANCHORS)) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        const anchor = entry[1];
        if (!anchor || typeof anchor.createdAt !== "string" || !validTime(anchor.time)) continue;
        this.anchors.set(entry[0], { createdAt: anchor.createdAt, time: anchor.time,
          ...(validTime(anchor.turnStartedAt) ? { turnStartedAt: anchor.turnStartedAt } : {}) });
      }
    } catch { /* Unavailable storage must not prevent opening the list. */ }
  }

  sort<T extends Session>(sessions: readonly T[]): (T & { listOrderAt: string })[] {
    let changed = false;
    const ordered = sessions.map(session => {
      const saved = this.anchors.get(session.id);
      const previous = saved?.createdAt === session.createdAt ? saved : undefined;
      // A canonical turn timestamp replaces a legacy fallback even if that
      // fallback was captured after the turn began. Ignore older snapshots.
      const incoming = validTime(session.lastTurnStartedAt) ? session.lastTurnStartedAt : undefined;
      const turnStartedAt = incoming && (!previous?.turnStartedAt || Date.parse(incoming) > Date.parse(previous.turnStartedAt))
        ? incoming : previous?.turnStartedAt;
      const time = turnStartedAt || previous?.time || (validTime(session.updatedAt) ? session.updatedAt
        : validTime(session.createdAt) ? session.createdAt : new Date(0).toISOString());
      if (!previous || previous.time !== time || previous.turnStartedAt !== turnStartedAt) {
        this.anchors.delete(session.id);
        this.anchors.set(session.id, { createdAt: session.createdAt, time, ...(turnStartedAt ? { turnStartedAt } : {}) });
        changed = true;
      }
      return { ...session, listOrderAt: time };
    });
    while (this.anchors.size > MAX_ANCHORS) this.anchors.delete(this.anchors.keys().next().value!);
    if (changed) try { this.storage?.setItem(STORAGE_KEY, JSON.stringify([...this.anchors])); } catch { /* Keep the in-memory order. */ }
    return ordered.sort((a, b) => Date.parse(b.listOrderAt) - Date.parse(a.listOrderAt) || a.id.localeCompare(b.id));
  }
}

let order: SessionOrder | undefined;
export function orderSessions<T extends Session>(sessions: readonly T[]) {
  if (!order) {
    let storage: Storage | undefined;
    try { storage = globalThis.localStorage; } catch { /* Storage may be disabled. */ }
    order = new SessionOrder(storage);
  }
  return order.sort(sessions);
}
