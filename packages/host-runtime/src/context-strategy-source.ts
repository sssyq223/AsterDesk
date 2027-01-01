// One authoritative source order per live HostProcess transport. The real
// HostProcess object owns one Rust child and never reconnects across generations.
const nextByHost = new WeakMap<object, number>();

export class ContextStrategySource {
  private readonly generations = new WeakMap<object, number>();

  bind(host: object): void {
    if (this.generations.has(host)) return;
    const generation = (nextByHost.get(host) ?? 0) + 1;
    if (!Number.isSafeInteger(generation)) throw new Error("Context strategy source generation exhausted");
    nextByHost.set(host, generation);
    this.generations.set(host, generation);
  }

  stamp(host: object, params: Record<string, unknown>): Record<string, unknown> {
    const sourceGeneration = this.generations.get(host);
    if (sourceGeneration === undefined) throw new Error("Context strategy source is not bound");
    return { ...params, sourceGeneration };
  }
}
