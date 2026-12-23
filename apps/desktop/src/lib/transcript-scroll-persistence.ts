import { IPC } from "@asterdesk/shared/protocol";
import {
  transcriptScrollDiagnostics,
  type createTranscriptScrollDiagnostics,
  type ScrollDiagnosticSample,
} from "./transcript-scroll-diagnostics";

type Diagnostics = ReturnType<typeof createTranscriptScrollDiagnostics>;
export type ScrollDiagnosticBatch = {
  version: 1;
  capture: string;
  startedAt: number;
  dropped: number;
  samples: ScrollDiagnosticSample[];
};

type Options = {
  schedule?: (flush: () => void) => () => void;
  onError?: (error: unknown) => void;
};

/** One renderer owns one bounded queue and one in-flight IPC, never transcript state. */
export function createTranscriptScrollPersistence(
  diagnostics: Diagnostics,
  send: (batch: ScrollDiagnosticBatch) => Promise<boolean>,
  options: Options = {},
) {
  let capture = crypto.randomUUID();
  let startedAt = Date.now();
  let dropped = 0;
  let queue: ScrollDiagnosticSample[] = [];
  let pending: Promise<void> | null = null;
  let disposed = false;
  let reportedFailure = false;
  const report = options.onError ?? ((error: unknown) => console.warn("[scroll-diagnostics] Log write failed", error));
  const flush = (): Promise<void> => {
    if (pending) return pending;
    if (!queue.length) return Promise.resolve();
    // Leave headroom for the envelope and newline beneath main's 64 KiB cap.
    // A row-diff sample is larger than a geometry-only sample; count is not enough.
    const encoder = new TextEncoder();
    let bytes = 0;
    let count = 0;
    for (const sample of queue) {
      const size = encoder.encode(JSON.stringify(sample)).byteLength + 1;
      if (bytes + size > 60 * 1024) break;
      bytes += size;
      count++;
    }
    if (count === 0) {
      queue.shift();
      dropped++;
      report(new Error("Diagnostic sample exceeds byte budget"));
      return flush();
    }
    const batch: ScrollDiagnosticBatch = { version: 1, capture, startedAt, dropped, samples: queue.splice(0, count) };
    pending = (async () => {
      try {
        if (!await send(batch)) throw new Error("Diagnostic log batch rejected");
        reportedFailure = false;
      } catch (error) {
        if (batch.capture === capture) dropped += batch.samples.length;
        if (!reportedFailure) { reportedFailure = true; report(error); }
      }
    })().finally(() => {
      pending = null;
      if (queue.length >= 80 || (disposed && queue.length)) void flush();
    });
    return pending;
  };
  const unsubscribeRecords = diagnostics.subscribeRecords(sample => {
    if (queue.length === 80) dropped++;
    else queue.push(sample);
    if (queue.length === 80 && !pending) void flush();
  });
  const unsubscribeState = diagnostics.subscribe(() => {
    if (diagnostics.read().enabled) {
      // An explicit new start discards the old queued capture just like the memory store.
      capture = crypto.randomUUID(); startedAt = Date.now(); queue = []; dropped = 0;
    } else void flush();
  });
  const cancel = (options.schedule ?? (callback => {
    const timer = setInterval(callback, 1000);
    return () => clearInterval(timer);
  }))(() => { void flush(); });
  return {
    flush,
    async dispose() {
      if (!disposed) {
        disposed = true; cancel(); unsubscribeRecords(); unsubscribeState();
      }
      while (pending || queue.length) await flush();
    },
  };
}

let installed = false;
/** Synchronous preload flag starts recording before the transcript's layout effects. */
export function installTranscriptScrollPersistence(): void {
  if (installed || typeof window === "undefined" || !window.piDesktop?.scrollDiagnosticsEnabled) return;
  const bridge = window.piDesktop;
  const persistence = createTranscriptScrollPersistence(transcriptScrollDiagnostics, async batch => {
    const result = await bridge.invoke<boolean>(IPC.invoke.scrollDiagnostics, batch);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  });
  installed = true;
  const flush = () => { void persistence.flush(); };
  const visibility = () => { if (document.visibilityState === "hidden") flush(); };
  const dispose = () => {
    window.removeEventListener("pagehide", dispose);
    window.removeEventListener("beforeunload", flush);
    document.removeEventListener("visibilitychange", visibility);
    transcriptScrollDiagnostics.stop();
    void persistence.dispose();
  };
  window.addEventListener("pagehide", dispose, { once: true });
  window.addEventListener("beforeunload", flush);
  document.addEventListener("visibilitychange", visibility);
  transcriptScrollDiagnostics.start();
}
