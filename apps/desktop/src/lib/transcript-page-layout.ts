import { createTranscriptSettleState, reduceTranscriptSettle } from "./transcript-settle";

/** Entry preparation is bounded independently of each physical history page. */
export const TRANSCRIPT_ENTRY_MAX_PAGES = 3;
export const TRANSCRIPT_ENTRY_MAX_MS = 2500;

export type TranscriptEntrySample = {
  loading: boolean;
  loadingOlder: boolean;
  eligible: boolean;
  canLoad: boolean;
  firstId: string | undefined;
  scrollHeight: number;
  clientHeight: number;
  bodyHeight: number;
  width: number;
  inset: number;
};

/** One navigation transaction: ready data, bounded prefill, then a stable reveal. */
export class TranscriptEntryPreparation {
  private startedAt: number | null = null;
  private settle = createTranscriptSettleState(0);
  private signature = "";
  private readonly requestedHeads = new Set<string | undefined>();

  step(sample: TranscriptEntrySample, now: number): "wait" | "load" | "reveal" {
    if (!sample.eligible) return "reveal";
    if (sample.loading) {
      this.settle = createTranscriptSettleState(now);
      return "wait";
    }
    if (this.startedAt === null) {
      this.startedAt = now;
      this.settle = createTranscriptSettleState(now);
    }
    // The budget bounds new prefill reads, not an already-started page commit.
    // Revealing while that read is pending exposes the latest tail first and
    // paints the upper history in a second visible pass when the page arrives.
    const budgetExpired = now - this.startedAt >= TRANSCRIPT_ENTRY_MAX_MS;
    if (sample.loadingOlder || sample.clientHeight <= 0) {
      this.settle = createTranscriptSettleState(now);
      return "wait";
    }
    const signature = JSON.stringify([sample.firstId, sample.bodyHeight, sample.width, sample.inset]);
    if (signature !== this.signature) {
      this.signature = signature;
      // Changing geometry resets stable frames, not the settle time cap.
      this.settle = createTranscriptSettleState(this.settle.startedAt);
    }
    const step = reduceTranscriptSettle(this.settle, sample, now);
    this.settle = step.state;
    if (!step.settled) return "wait";
    if (!budgetExpired && sample.canLoad && sample.scrollHeight <= sample.clientHeight + 1 &&
        this.requestedHeads.size < TRANSCRIPT_ENTRY_MAX_PAGES &&
        !this.requestedHeads.has(sample.firstId)) {
      this.requestedHeads.add(sample.firstId);
      this.settle = createTranscriptSettleState(now);
      return "load";
    }
    return "reveal";
  }
}

/**
 * Keep a followed short tail on the real bottom before older rows are prepended.
 * This is top alignment space, not answer runway: older rows consume it, and it
 * can never exceed a viewport. The reserve/manual owners do not call this.
 */
export function alignTranscriptTail(scroller: HTMLElement, content: HTMLElement): void {
  const previous = Number.parseFloat(content.style.getPropertyValue("--transcript-history-fill")) || 0;
  const naturalHeight = content.getBoundingClientRect().height - previous;
  const fill = Math.max(0, Math.min(scroller.clientHeight, scroller.clientHeight - naturalHeight));
  if (Math.abs(fill - previous) < 0.5) return;
  if (fill > 0) content.style.setProperty("--transcript-history-fill", `${fill}px`);
  else content.style.removeProperty("--transcript-history-fill");
}
