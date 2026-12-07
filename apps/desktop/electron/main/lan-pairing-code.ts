import { randomInt } from "node:crypto";

/** A temporary human-readable alias, never a persistent device credential. */
export class LanPairingCode {
  private current?: { code: string; token: string; deadline: number; attempts: number };

  private readonly now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  issue(token: string, invitationExpiresAt?: string): { code: string; codeExpiresAt: string } {
    const deadline = Math.min(this.now() + 5 * 60_000, invitationExpiresAt ? Date.parse(invitationExpiresAt) : Infinity);
    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    this.current = { code, token, deadline, attempts: 0 };
    return { code, codeExpiresAt: new Date(deadline).toISOString() };
  }

  /** Consume synchronously before awaiting the regular pairing flow. */
  redeem(input: unknown): string | null {
    if (typeof input !== "string") return null;
    const code = input.normalize("NFKC").replace(/[\s-]/g, "");
    if (!/^\d{6}$/.test(code)) return null;
    const current = this.current;
    if (!current || current.deadline <= this.now() || current.attempts >= 5) return null;
    if (code !== current.code) { current.attempts++; return null; }
    this.current = undefined;
    return current.token;
  }
}
