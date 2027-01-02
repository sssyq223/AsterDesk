import { randomUUID } from "node:crypto";
import type { ContextCompactionProgress } from "@asterdesk/shared";

/** A display slot survives failed attempts; it never selects model history. */
export class CompactionPresentation {
  current?: ContextCompactionProgress;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly save: (progress: ContextCompactionProgress) => Promise<unknown>,
    restored?: ContextCompactionProgress) {
    this.current = restored && { ...durableProgress(restored), phase: (restored.phase === "running" || restored.phase === "prepared") ? "interrupted" : restored.phase };
  }

  begin(throughMessageId: string): ContextCompactionProgress {
    this.current = { version: 1, id: this.current?.id ?? randomUUID(),
      throughMessageId: this.current?.throughMessageId ?? throughMessageId,
      phase: "running", attempt: (this.current?.attempt ?? 0) + 1, startedAt: new Date().toISOString() };
    this.persist();
    return this.current;
  }

  /** The summary is ready in memory, but model history has not changed. */
  prepared(preview?: ContextCompactionProgress["preview"]): ContextCompactionProgress | undefined {
    if (this.current?.phase !== "running") return this.current?.phase === "prepared" ? this.current : undefined;
    this.current = { ...this.current, phase: "prepared", ...(preview ? { preview } : {}) };
    this.persist();
    return this.current;
  }

  fail(interrupted = false): ContextCompactionProgress | undefined {
    if (!this.current) return undefined;
    this.current = { ...durableProgress(this.current), phase: interrupted ? "interrupted" : "failed" };
    this.persist();
    return this.current;
  }

  private persist(): void {
    if (!this.current) return;
    const progress = durableProgress(this.current);
    this.writes = this.writes.then(() => this.save(progress)).then(() => undefined).catch(error => {
      // Presentation storage must not prevent context safety/recovery.
      console.error("[agent-runtime] compaction presentation persistence failed", String(error));
    });
  }

  async beforeCheckpoint(): Promise<void> { await this.writes; }
  complete(): void { this.current = undefined; }
}

/** Explicit allowlist for the host's versioned, summary-free pending slot. */
function durableProgress(progress: ContextCompactionProgress): ContextCompactionProgress {
  return { version: progress.version, id: progress.id, throughMessageId: progress.throughMessageId,
    phase: progress.phase, attempt: progress.attempt,
    ...(progress.startedAt !== undefined ? { startedAt: progress.startedAt } : {}) };
}
