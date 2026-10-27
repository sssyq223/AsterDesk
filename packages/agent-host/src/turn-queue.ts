import { racpError } from "./errors.js";
import type { QueueReorderDirection, QueueStore, QueuedTurnRecord } from "./ports.js";

/**
 * Delivery order: promoted entries first in click order (ascending `priority`),
 * then the remaining entries in arrival order. Equal entries keep their
 * current index, so the mirror never reshuffles what it cannot order.
 */
function orderQueue(records: QueuedTurnRecord[]): QueuedTurnRecord[] {
  return records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => {
      const left = a.record.priority;
      const right = b.record.priority;
      if (left === undefined && right === undefined) return a.index - b.index;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return left - right || a.index - b.index;
    })
    .map((entry) => entry.record);
}

/** The next place in a session's priority block: promoted entries append. */
function nextPriority(records: QueuedTurnRecord[]): number {
  return records.reduce((highest, record) => Math.max(highest, record.priority ?? 0), 0) + 1;
}

/** Index of the adjacent neighbour that a reorder may swap with, or `-1`. */
function adjacentIndex(
  records: QueuedTurnRecord[],
  index: number,
  direction: QueueReorderDirection,
): number {
  const step = direction === "up" ? -1 : 1;
  for (let candidate = index + step; candidate >= 0 && candidate < records.length; candidate += step) {
    if (records[candidate]?.priority === undefined) return candidate;
  }
  return -1;
}

/**
 * The Host-owned per-session turn queue (spec §7.3, D375). Records are kept
 * in the injected store and mirrored in memory in delivery order: promoted
 * entries first in click order, then the rest in arrival order. A queue that
 * was restored from the store starts held until controller authorization
 * (attach or an accepted local prompt), so a reboot never starts work unattended.
 */
export class TurnQueue {
  private readonly bySession = new Map<string, QueuedTurnRecord[]>();
  private readonly held = new Set<string>();
  private readonly mutations = new Map<string, Promise<unknown>>();

  /** Serialize durable mutations, including admission and draining, per session. */
  private mutate<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(sessionId) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    this.mutations.set(sessionId, result);
    void result.finally(() => {
      if (this.mutations.get(sessionId) === result) this.mutations.delete(sessionId);
    }).catch(() => {});
    return result;
  }

  constructor(
    private readonly store: QueueStore,
    private readonly maxPerSession: number,
  ) {}

  /** Load persisted records and hold every session that has any. */
  async restore(): Promise<number> {
    const records = await this.store.listAll();
    this.bySession.clear();
    this.held.clear();
    for (const record of records) {
      const queue = this.bySession.get(record.sessionId) ?? [];
      queue.push(record);
      this.bySession.set(record.sessionId, queue);
      this.held.add(record.sessionId);
    }
    // A store that only preserves arrival order still restores the priority
    // block first.
    for (const sessionId of this.bySession.keys()) {
      const queue = this.bySession.get(sessionId) ?? [];
      this.bySession.set(sessionId, orderQueue(queue));
    }
    return records.length;
  }

  isHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  /** Hold an admitted queue until an explicit recovery action succeeds. */
  /** Hold an admitted queue until an explicit recovery action succeeds. */
  pause(sessionId: string): void {
    this.held.add(sessionId);
  }
  resume(sessionId: string): void {
    this.held.delete(sessionId);
  }

  list(sessionId: string): QueuedTurnRecord[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  /** Remove legacy system-generated continuation prompts from durable storage. */
  async removeMatching(predicate: (record: QueuedTurnRecord) => boolean): Promise<number> {
    let removed = 0;
    for (const sessionId of [...this.bySession.keys()]) {
      await this.mutate(sessionId, async () => {
        for (const record of [...(this.bySession.get(sessionId) ?? [])]) {
          if (!predicate(record)) continue;
          if (await this.removeUnlocked(sessionId, record.id)) removed += 1;
        }
      });
    }
    return removed;
  }

  size(sessionId: string): number {
    return this.bySession.get(sessionId)?.length ?? 0;
  }

  async editText(sessionId: string, id: string, content: string): Promise<void> {
    await this.mutate(sessionId, async () => {
      const record = this.find(id);
      if (!record || record.sessionId !== sessionId || record.sessionMessageId) throw racpError("CONFLICT", "queued user input is no longer editable");
      if (!content.trim() && !record.attachments?.length) throw racpError("INVALID_ARGUMENT", "input cannot be empty");
      if (!this.store.editText) throw racpError("CAPABILITY_UNAVAILABLE", "queue editing is unavailable");
      if (!await this.store.editText(id, content)) throw racpError("CONFLICT", "queued input has already started");
      record.content = content;
    });
  }

  peek(sessionId: string): QueuedTurnRecord | undefined {
    return this.bySession.get(sessionId)?.[0];
  }

  position(sessionId: string, id: string): number | undefined {
    const index = (this.bySession.get(sessionId) ?? []).findIndex((record) => record.id === id);
    return index === -1 ? undefined : index + 1;
  }

  find(id: string): QueuedTurnRecord | undefined {
    for (const queue of this.bySession.values()) {
      const record = queue.find((candidate) => candidate.id === id);
      if (record) return record;
    }
    return undefined;
  }

  push(record: QueuedTurnRecord, maxPerSession = this.maxPerSession): Promise<number> {
    return this.mutate(record.sessionId, () => this.pushUnlocked(record, maxPerSession));
  }

  private async pushUnlocked(record: QueuedTurnRecord, maxPerSession: number): Promise<number> {
    const queue = this.bySession.get(record.sessionId) ?? [];
    if (queue.length >= maxPerSession) {
      throw racpError("AGENT_BUSY", "the session queue is full", {
        details: { queueFull: true, maxQueuedTurnsPerSession: maxPerSession },
      });
    }
    await this.store.push(record);
    // A plain entry always lands after the priority block.
    queue.push(record);
    this.bySession.set(record.sessionId, queue);
    return queue.length;
  }

  remove(sessionId: string, id: string, removeDurably?: (record: QueuedTurnRecord) => Promise<void>): Promise<QueuedTurnRecord | undefined> {
    return this.mutate(sessionId, () => this.removeUnlocked(sessionId, id, removeDurably));
  }

  private async removeUnlocked(sessionId: string, id: string, removeDurably?: (record: QueuedTurnRecord) => Promise<void>): Promise<QueuedTurnRecord | undefined> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return undefined;
    const index = queue.findIndex((record) => record.id === id);
    if (index === -1) return undefined;
    // Collaboration cancellation already deletes its durable queue row in the
    // same transaction. Do not follow it with another fallible store removal.
    if (removeDurably) await removeDurably(queue[index]!);
    else await this.store.remove(id);
    const [record] = queue.splice(index, 1);
    if (queue.length === 0) this.bySession.delete(sessionId);
    return record;
  }

  /** Take the head for execution. */
  shift(sessionId: string): Promise<QueuedTurnRecord | undefined> {
    return this.mutate(sessionId, async () => {
      const head = this.peek(sessionId);
      return head ? this.removeUnlocked(sessionId, head.id) : undefined;
    });
  }

  /**
   * Promote one entry to the end of its session's priority block ("send now").
   * `false` when the entry is not queued or already promoted: promotion is
   * one-way, so the mirror never moves a promoted entry again.
   */
  promote(sessionId: string, id: string): Promise<boolean> {
    return this.mutate(sessionId, () => this.promoteUnlocked(sessionId, id));
  }

  private async promoteUnlocked(sessionId: string, id: string): Promise<boolean> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return false;
    const record = queue.find((candidate) => candidate.id === id);
    if (!record || record.priority !== undefined) return false;
    if (this.store.prioritize) await this.store.prioritize(id);
    record.priority = nextPriority(queue);
    this.bySession.set(sessionId, orderQueue(queue));
    return true;
  }

  /**
   * Swap one plain-queue entry with its adjacent non-prioritized neighbour.
   * `false` when the entry is missing, promoted, or already at that edge; a
   * promoted entry is never used as a neighbour.
   */
  reorder(sessionId: string, id: string, direction: QueueReorderDirection): Promise<boolean> {
    return this.mutate(sessionId, () => this.reorderUnlocked(sessionId, id, direction));
  }

  private async reorderUnlocked(sessionId: string, id: string, direction: QueueReorderDirection): Promise<boolean> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return false;
    const index = queue.findIndex((record) => record.id === id);
    if (index === -1 || queue[index]?.priority !== undefined) return false;
    let destination: number;
    if (typeof direction === "string") {
      destination = adjacentIndex(queue, index, direction);
    } else {
      if (direction.sessionId !== sessionId || direction.targetId === id) return false;
      const target = queue.find((record) => record.id === direction.targetId);
      if (!target || target.priority !== undefined) return false;
      destination = queue.filter((record) => record.id !== id).indexOf(target) + (direction.placement === "after" ? 1 : 0);
    }
    if (destination === -1 || destination === index) return false;
    if (this.store.reorder && !(await this.store.reorder(id, direction))) return false;
    const [current] = queue.splice(index, 1);
    queue.splice(destination, 0, current!);
    return true;
  }
}
