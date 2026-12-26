import { AsyncLocalStorage } from "node:async_hooks";

export type BrowserActivityContext = { sessionId: string; turnId?: string; signal: AbortSignal };
type Scope = BrowserActivityContext & { ended: boolean; guests: Set<number>; end: () => void };

/** Visible presence follows in-flight browser work, not a retained debugger. */
export class BrowserActivity {
  private readonly context = new AsyncLocalStorage<Scope>();
  private readonly scopes = new Set<Scope>();
  private readonly guests = new Map<number, { count: number; changed: (active: boolean) => void }>();

  async run<T>(input: BrowserActivityContext, operation: () => Promise<T>): Promise<T> {
    input.signal.throwIfAborted();
    const scope: Scope = { ...input, ended: false, guests: new Set(), end: () => {
      if (scope.ended) return;
      scope.ended = true;
      input.signal.removeEventListener("abort", scope.end);
      this.scopes.delete(scope);
      for (const id of scope.guests) {
        const guest = this.guests.get(id);
        if (!guest || --guest.count > 0) continue;
        this.guests.delete(id);
        guest.changed(false);
      }
    } };
    this.scopes.add(scope);
    input.signal.addEventListener("abort", scope.end, { once: true });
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
    if (!scope || scope.ended || scope.guests.has(id)) return;
    scope.guests.add(id);
    const guest = this.guests.get(id);
    if (guest) guest.count++;
    else {
      this.guests.set(id, { count: 1, changed });
      changed(true);
    }
  }

  clear(sessionId?: string, turnId?: string): void {
    for (const scope of this.scopes) {
      if (sessionId !== undefined && scope.sessionId !== sessionId) continue;
      if (turnId !== undefined && scope.turnId !== turnId) continue;
      scope.end();
    }
  }
}
