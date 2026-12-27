import { AsyncLocalStorage } from "node:async_hooks";

export type BrowserActivityContext = { sessionId: string; turnId?: string; signal: AbortSignal };
type Presence = { sessionId: string; turnId?: string; guests: Set<number>; scopes: Set<Scope>; forgotten: Set<number> };
type Scope = BrowserActivityContext & { ended: boolean; presence: Presence; end: () => void };

/** Operation guards expire per call; visible presence lasts through the owning turn. */
export class BrowserActivity {
  private readonly context = new AsyncLocalStorage<Scope>();
  private readonly turns = new Set<Presence>();
  private readonly guests = new Map<number, { owners: Set<Presence>; changed: (active: boolean) => void }>();

  async run<T>(input: BrowserActivityContext, operation: () => Promise<T>): Promise<T> {
    input.signal.throwIfAborted();
    // Only identified turns may retain presence between calls. Other consumers keep call scope.
    const presence = (input.turnId && [...this.turns].find(owner => owner.sessionId === input.sessionId && owner.turnId === input.turnId)) ||
      { sessionId: input.sessionId, turnId: input.turnId, guests: new Set<number>(), scopes: new Set<Scope>(), forgotten: new Set<number>() };
    this.turns.add(presence);
    const scope: Scope = { ...input, ended: false, presence, end: () => {
      if (scope.ended) return;
      scope.ended = true;
      input.signal.removeEventListener("abort", abort);
      presence.scopes.delete(scope);
      if (!presence.turnId && presence.scopes.size === 0) this.release(presence);
    } };
    const abort = () => { scope.end(); if (presence.scopes.size === 0) this.release(presence); };
    presence.scopes.add(scope);
    input.signal.addEventListener("abort", abort, { once: true });
    try { return await this.context.run(scope, operation); }
    finally { scope.end(); }
  }

  /** Capture the original operation; a later scope cannot revive a stopped gesture. */
  guard(): () => void {
    const scope = this.context.getStore();
    return () => {
      scope?.signal.throwIfAborted();
      if (scope?.ended) throw new Error("Browser activity ended");
    };
  }

  touch(id: number, changed: (active: boolean) => void): void {
    const scope = this.context.getStore();
    if (!scope || scope.ended || scope.signal.aborted || scope.presence.guests.has(id) || scope.presence.forgotten.has(id)) return;
    const presence = scope.presence;
    presence.guests.add(id);
    let guest = this.guests.get(id);
    if (!guest) {
      guest = { owners: new Set(), changed };
      this.guests.set(id, guest);
    }
    guest.owners.add(presence);
    if (guest.owners.size === 1) guest.changed(true);
  }

  private release(presence: Presence): void {
    if (!this.turns.delete(presence)) return;
    for (const scope of [...presence.scopes]) scope.end();
    for (const id of presence.guests) {
      const guest = this.guests.get(id);
      if (!guest) continue;
      guest.owners.delete(presence);
      if (guest.owners.size === 0) { this.guests.delete(id); guest.changed(false); }
    }
    presence.guests.clear();
  }

  clear(sessionId?: string, turnId?: string): void {
    for (const presence of [...this.turns]) {
      if (sessionId !== undefined && presence.sessionId !== sessionId) continue;
      if (turnId !== undefined && presence.turnId !== turnId) continue;
      this.release(presence);
    }
  }

  forget(id: number): void {
    this.guests.delete(id);
    for (const presence of this.turns) {
      presence.guests.delete(id);
      presence.forgotten.add(id);
    }
  }
}
