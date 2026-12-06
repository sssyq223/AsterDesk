/** Admission belongs to a run, not to the reusable runtime's cancellation flag. */
export class DelegationLifecycle {
  private admission = { open: true };
  private retirement?: Promise<void>;

  get settlement(): Promise<void> | undefined { return this.retirement; }

  begin(): void {
    this.close();
    this.admission = { open: true };
  }

  close(): void { this.admission.open = false; }

  capture(signal?: AbortSignal): () => boolean {
    const admission = this.admission;
    return () => admission.open && !signal?.aborted;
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
