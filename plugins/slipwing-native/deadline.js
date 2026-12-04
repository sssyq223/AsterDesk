"use strict";
const error = (code, message) => Object.assign(new Error(message), { code });
// Rust plugin dispatch defaults to 60s. Keep 20s for transport and the runner's
// two bounded 5s taskkill attempts, 3s close wait and temporary-file cleanup.
const MAX_CALL_MS = 40_000;
const MAX_APPROVAL_MS = 25_000;
class InvocationDeadline {
  constructor(timeoutMs, { now = Date.now, startedAt = now(), signal } = {}) {
    this.now = now;
    this.deadline = startedAt + Math.min(timeoutMs, MAX_CALL_MS);
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.callerSignal = signal;
    this.forwardAbort = () => this.cancel(error("STOPPED", "Tool invocation cancelled."));
    signal?.addEventListener("abort", this.forwardAbort, { once: true });
    this.timer = setTimeout(() => this.expire(), Math.max(0, this.deadline - now()));
    if (signal?.aborted) this.forwardAbort();
  }
  expire() { this.cancel(error("TIMEOUT", "The Slipwing call budget expired. Inspect current app state before resuming.")); }
  cancel(reason) { if (!this.signal.aborted) this.controller.abort(reason); }
  check() {
    if (this.now() >= this.deadline) this.expire();
    if (this.signal.aborted) throw this.signal.reason;
  }
  remaining() { this.check(); return Math.floor(this.deadline - this.now()); }
  // Only race read-only host IPC. Owned preparation/native processes must be
  // awaited through cancellation so their cleanup retains the serialized slot.
  read(operation) {
    this.check();
    return new Promise((resolve, reject) => {
      const cleanup = () => this.signal.removeEventListener("abort", abort);
      const abort = () => { cleanup(); reject(this.signal.reason); };
      this.signal.addEventListener("abort", abort, { once: true });
      Promise.resolve().then(() => { this.check(); return operation(); }).then(
        value => { cleanup(); resolve(value); },
        failure => { cleanup(); reject(failure); }
      );
      if (this.signal.aborted) abort();
    });
  }
  dispose() {
    clearTimeout(this.timer);
    this.callerSignal?.removeEventListener("abort", this.forwardAbort);
  }
}
module.exports = { InvocationDeadline, MAX_CALL_MS, MAX_APPROVAL_MS };
