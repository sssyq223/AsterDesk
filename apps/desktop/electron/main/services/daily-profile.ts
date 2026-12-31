type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Job = { day: string; context: unknown };
export type DailyExtraction = (sessionId: string, job: Job, signal: AbortSignal) => Promise<readonly unknown[]>;

// Driven by the assistant controller clock. No model work runs on its serial queue.
export class DailyProfile {
  private checked = "";
  private retryAt = 0;
  private failures = 0;
  private running?: Promise<void>;
  private abort?: AbortController;
  private readonly extract: DailyExtraction;
  private readonly log: (error: Error) => void;
  private readonly changed: () => void;

  constructor(extract: DailyExtraction, log: (error: Error) => void, changed: () => void) {
    this.extract = extract;
    this.log = log;
    this.changed = changed;
  }

  tick(sessionId: string, host: Host, now: number, current: () => boolean) {
    const key = sessionId + ":" + new Date(now).toDateString();
    if (this.running || (key === this.checked && now < this.retryAt)) return;
    if (this.checked !== key) this.failures = 0;
    this.checked = key;
    this.retryAt = now + 15 * 60_000;
    const abort = this.abort = new AbortController();
    this.running = this.refresh(sessionId, host, current, abort.signal)
      .then(() => { this.failures = 0; })
      .catch(() => {
        if (abort.signal.aborted) return;
        if (++this.failures >= 3) this.retryAt = Infinity;
        this.log(Error("Daily profile refresh failed"));
      })
      .finally(() => { this.running = undefined; this.abort = undefined; });
    return this.running;
  }

  private async refresh(sessionId: string, host: Host, current: () => boolean, signal: AbortSignal) {
    for (let i = 0; i < 6 && current() && !signal.aborted; ++i) {
      const job = await host.call<Job | null>("memory.dailyProfile", { sessionId, action: "prepare" });
      if (!job || signal.aborted || !current()) return;
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
      const candidates = await this.extract(sessionId, job, timeout);
      timeout.throwIfAborted();
      if (!current()) return;
      await host.call("memory.dailyProfile", { sessionId, action: "apply", job, candidates });
      if (!signal.aborted && current()) this.changed();
    }
  }

  stop() {
    this.abort?.abort();
    return this.running;
  }
}
