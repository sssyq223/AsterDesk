import { getHeapStatistics } from "node:v8";

/** Low-frequency, metadata-only worker samples. Never serialize session data. */
export function startMemoryDiagnostics(
  sessions: () => ReadonlyArray<Record<string, string | number | boolean>>,
  write: (line: string) => void,
): () => void {
  const timer = setInterval(() => {
    try {
      const states = sessions();
      if (!states.length) return;
      write(`[agent-sidecar] memory ${JSON.stringify({
        timestamp: new Date().toISOString(), pid: process.pid,
        ...process.memoryUsage(), heapLimit: getHeapStatistics().heap_size_limit, sessions: states,
      })}\n`);
    } catch {
      // Optional diagnostics must not interrupt an executing session or retry
      // writing to a closed/backpressured diagnostic sink.
    }
  }, 60000);
  timer.unref();
  return () => clearInterval(timer);
}
