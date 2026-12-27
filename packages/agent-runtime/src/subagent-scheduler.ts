import { randomUUID } from "node:crypto";
import type { DelegationRecord } from "./runtime.js";

/** One session, one set of receipts. Tokens authorize a wake, never a report body. */
export class SubagentScheduler {
  readonly records = new Map<string, DelegationRecord>();
  private paused = false;
  private busy = false;
  private token = "";

  constructor(
    private readonly ready?: () => void,
    private readonly status?: (running: number, pending: number) => void,
  ) {}

  unread(): DelegationRecord[] {
    return [...this.records.values()].filter(record => !record.reportDelivered &&
      !record.stopRequested && record.status !== "running" &&
      record.status !== "stopped" && record.status !== "aborted");
  }

  deliverable() { return this.paused ? [] : this.unread(); }
  pending() { return { ready: Boolean(this.token), token: this.token }; }

  begin(user: boolean) {
    this.busy = true;
    if (user) this.paused = false;
    this.changed();
  }

  pause() {
    this.paused = true;
    this.changed();
  }

  finish() {
    this.busy = false;
    this.changed();
  }

  changed() {
    const pending = this.unread().length;
    const running = [...this.records.values()].filter(record => record.status === "running").length;
    const wake = pending && !this.paused && !this.busy;
    const announce = wake && !this.token;
    this.token = wake ? this.token || randomUUID() : "";
    this.status?.(running, pending);
    if (announce) this.ready?.();
  }
}
