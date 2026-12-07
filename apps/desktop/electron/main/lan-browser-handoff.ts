import { randomBytes } from "node:crypto";

/** A one-use browser transfer bound to an existing invitation, never a device. */
export class LanBrowserHandoff {
  private readonly entries = new Map<string, { invitationHash: string; expiresAt: number }>();

  private readonly now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  issue(invitationHash: string, invitationExpiresAt?: string): { id: string; expiresAt: number } {
    this.prune();
    // Bound memory even when a valid reusable QR is opened repeatedly.
    const oldest = this.entries.keys().next().value;
    if (this.entries.size >= 128 && oldest !== undefined) this.entries.delete(oldest);
    const id = randomBytes(32).toString("base64url");
    const expiresAt = Math.min(this.now() + 120_000, invitationExpiresAt ? Date.parse(invitationExpiresAt) : Infinity);
    this.entries.set(id, { invitationHash, expiresAt });
    return { id, expiresAt };
  }

  /** Consume before asynchronous credential issuance so concurrent guests cannot win. */
  take(id: string): string | null {
    this.prune();
    const entry = this.entries.get(id);
    this.entries.delete(id);
    return entry?.invitationHash ?? null;
  }

  clear(): void { this.entries.clear(); }

  private prune(): void {
    for (const [id, entry] of this.entries) if (entry.expiresAt <= this.now()) this.entries.delete(id);
  }
}
