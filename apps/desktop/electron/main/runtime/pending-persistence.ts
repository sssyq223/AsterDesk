/** Own event-persistence continuations without duplicating turn finalization claims. */
export function createPendingPersistence(
  finalizations: ReadonlyMap<string, Promise<void>> = new Map(),
) {
  const pending = new Set<Promise<unknown>>();

  // Callers attach their domain-specific failure logger before registering.
  // Observe both outcomes here so cleanup never creates a floating rejection.
  function track(task: Promise<unknown>): void {
    pending.add(task);
    void task.then(
      () => { pending.delete(task); },
      () => { pending.delete(task); },
    );
  }

  async function drain(): Promise<void> {
    const failures: unknown[] = [];
    for (;;) {
      // The finalizer owns/removes its own records. Read that live table rather
      // than keeping a second index; event continuations can outlive the record.
      const tasks = [...new Set([...finalizations.values(), ...pending])];
      if (tasks.length === 0) break;
      const results = await Promise.allSettled(tasks);
      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      // Work registered while awaiting (including by a completion callback)
      // belongs to this drain too. Settled work is removed, never retried.
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "Pending persistence failed");
    }
  }

  return { track, drain };
}
