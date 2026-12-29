/** Admission belongs to a run, not to the reusable runtime's cancellation flag. */
export class DelegationLifecycle {
  private admission = new AbortController();

  get signal(): AbortSignal { return this.admission.signal; }
  private retirement?: Promise<void>;

  get settlement(): Promise<void> | undefined { return this.retirement; }

  begin(): void {
    this.close();
    this.admission = new AbortController();
  }

  close(): void { this.admission.abort(); }

  capture(signal?: AbortSignal): () => boolean {
    const admission = this.admission;
    return () => !admission.signal.aborted && !signal?.aborted;
  }

  /** Signal first, then join the existing completion that includes cleanup. */
  retire(records: ReadonlyArray<{ abort: () => void; completion: Promise<void> }>): Promise<void> {
    this.close();
    if (this.retirement) return this.retirement;
    const retirement = Promise.all(records.map((record) => record.completion))
      .then(() => undefined)
      .finally(() => {
        if (this.retirement === retirement) this.retirement = undefined;
      });
    this.retirement = retirement;
    for (const record of records) record.abort();
    return retirement;
  }
}
