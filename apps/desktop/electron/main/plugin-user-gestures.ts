import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const PLUGIN_USER_GESTURE_TTL_MS = 5_000;
export const MAX_PLUGIN_USER_GESTURES = 256;
type Owner = { disposing?: boolean };
type Gesture = { owner: Owner; expiresAt: number; claimed: boolean };

/** Host-issued, one-activation leases tied to an exact loaded plugin instance. */
export class PluginUserGestures {
  private readonly tokens = new Map<string, Gesture>();
  private readonly context = new AsyncLocalStorage<string | undefined>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  begin(owner: Owner): string | undefined {
    this.prune();
    if (owner.disposing) return undefined;
    while (this.tokens.size >= MAX_PLUGIN_USER_GESTURES) {
      this.tokens.delete(this.tokens.keys().next().value!);
    }
    const token = randomUUID();
    this.tokens.set(token, { owner, expiresAt: this.now() + PLUGIN_USER_GESTURE_TTL_MS, claimed: false });
    return token;
  }

  run<T>(owner: Owner, token: unknown, operation: () => T): T {
    return this.context.run(this.valid(owner, token) ? token as string : undefined, operation);
  }

  current(owner: Owner): string | undefined {
    const token = this.context.getStore();
    return this.valid(owner, token) ? token : undefined;
  }

  /** Reserve one activation, retaining expiry and lifecycle revocation while I/O runs. */
  claim(owner: Owner): (() => boolean) | undefined {
    const token = this.current(owner);
    if (!token) return undefined;
    const gesture = this.tokens.get(token)!;
    gesture.claimed = true;
    return () => !owner.disposing && this.tokens.get(token) === gesture && this.now() < gesture.expiresAt;
  }

  consume(owner: Owner): boolean {
    return this.claim(owner) !== undefined;
  }

  end(token: string | undefined): void {
    if (token) this.tokens.delete(token);
  }

  revoke(owner: Owner): void {
    for (const [token, gesture] of this.tokens) {
      if (gesture.owner === owner) this.tokens.delete(token);
    }
  }

  private valid(owner: Owner, token: unknown): boolean {
    this.prune();
    const gesture = typeof token === "string" ? this.tokens.get(token) : undefined;
    return !owner.disposing && gesture?.owner === owner && !gesture.claimed;
  }

  private prune(): void {
    const now = this.now();
    for (const [token, gesture] of this.tokens) {
      if (gesture.expiresAt <= now || gesture.owner.disposing) this.tokens.delete(token);
    }
  }
}
