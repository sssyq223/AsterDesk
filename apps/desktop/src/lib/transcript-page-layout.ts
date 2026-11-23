export type TranscriptEntrySample = {
  loading: boolean;
  eligible: boolean;
};

/** Entry waits only for primary data, never for older pages or stable frames. */
export class TranscriptEntryPreparation {
  step(sample: TranscriptEntrySample): "wait" | "reveal" {
    return sample.eligible && sample.loading ? "wait" : "reveal";
  }
}
