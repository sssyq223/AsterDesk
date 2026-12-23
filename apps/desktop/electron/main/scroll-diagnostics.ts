import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const SOURCES = new Set([
  "mount", "unmount", "pane-visibility", "capture-start", "native-scroll",
  "reader-input", "resize", "mutation", "composer-layout", "automatic", "activation",
  "revisit", "reveal-frame", "follow", "follow-frame", "message-layout",
  "resize-observer", "mutation-observer", "detail-replace",
]);
const STAGES = new Set(["event", "before", "after"]);
const FLAGS = ["visible", "running", "manual", "pinned", "reserve", "dockPending"] as const;
const GEOMETRY = ["scrollTop", "scrollHeight", "clientHeight", "contentHeight",
  "paddingBottom", "dockHeight", "anchorSerial"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LINE_BYTES = 64 * 1024;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const ROW_PHASES = new Set(["detail-before", "detail-after", "layout"]);
const ROW_KINDS = new Set(["user", "assistant", "tool", "system", "other"]);
const ROW_CHANGES = new Set(["added", "removed", "changed", "unchanged"]);
const ROW_COUNTS = ["beforeIndex", "blocks", "parts", "expanded", "collapsed",
  "text", "thinking", "tools"] as const;
const ROW_GEOMETRY = ["top", "height", "beforeTop", "beforeHeight"] as const;

type DiagnosticRow = Record<string, string | number>;
type RowDiff = { phase: string; baseline: number; total: number; omitted: number; rows: DiagnosticRow[] };
type Sample = Record<string, string | number | boolean | null | RowDiff>;
type Failure = { count: number; error: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e9;
}

function isInteger(value: unknown, minimum: number): value is number {
  return isNumber(value) && Number.isInteger(value) && value >= minimum;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function isRowInteger(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum;
}

function sanitizeRowDiff(value: unknown): RowDiff | null {
  if (!isRecord(value)) return null;
  const { phase, baseline, total, omitted, rows: inputRows } = value;
  if (typeof phase !== "string" || !ROW_PHASES.has(phase) || !isRowInteger(baseline, 0) ||
      !isRowInteger(total, 0) || total > 100_000 || !isRowInteger(omitted, 0) ||
      !Array.isArray(inputRows) || inputRows.length > 40) return null;
  const rows: DiagnosticRow[] = [];
  for (const input of inputRows) {
    if (!isRecord(input)) return null;
    const { id, kind, change, index } = input;
    if (!isRowInteger(id, 1) || typeof kind !== "string" || !ROW_KINDS.has(kind) ||
        typeof change !== "string" || !ROW_CHANGES.has(change) || !isRowInteger(index, 0)) return null;
    const row: DiagnosticRow = { id, kind, change, index };
    for (const key of ROW_COUNTS) {
      const count = input[key];
      if (count === undefined) continue;
      if (!isRowInteger(count, 0)) return null;
      row[key] = count;
    }
    for (const key of ROW_GEOMETRY) {
      const number = input[key];
      if (number === undefined) continue;
      if (typeof number !== "number" || !Number.isFinite(number) ||
          ((key === "height" || key === "beforeHeight") && number < 0)) return null;
      row[key] = number;
    }
    rows.push(row);
  }
  return { phase, baseline, total, omitted, rows };
}

/** Rebuild every persisted field; unknown properties never enter the output. */
function sanitize(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const { version, capture, startedAt, dropped, samples: rows } = value;
  if (version !== 1 || !isUuid(capture) ||
      // Epoch milliseconds necessarily exceed the geometry/counter bound of 1e9.
      typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt < 0 ||
      !isInteger(dropped, 0) || !Array.isArray(rows) || rows.length < 1 || rows.length > 80) return null;

  const samples: Sample[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return null;
    const { sequence, time, sessionId, source, stage, runway } = row;
    if (!isInteger(sequence, 1) || !isNumber(time) || time < 0 || !isUuid(sessionId) ||
        typeof source !== "string" || !SOURCES.has(source) ||
        typeof stage !== "string" || !STAGES.has(stage) || !isNumber(runway)) return null;
    const sample: Sample = { sequence, time, sessionId, source, stage, runway };
    for (const key of FLAGS) {
      const flag = row[key];
      if (typeof flag !== "boolean") return null;
      sample[key] = flag;
    }
    for (const key of GEOMETRY) {
      const number = row[key];
      if (number === undefined) continue;
      if (!isNumber(number)) return null;
      sample[key] = number;
    }
    for (const key of ["anchorTop", "anchorDocumentTop"] as const) {
      const number = row[key];
      if (number === undefined) continue;
      if (number !== null && !isNumber(number)) return null;
      sample[key] = number;
    }
    const rowDiff = row.rowDiff;
    if (rowDiff !== undefined) {
      const sanitized = sanitizeRowDiff(rowDiff);
      if (sanitized === null) return null;
      sample.rowDiff = sanitized;
    }
    samples.push(sample);
  }

  // Bound the input as well as the output, including discarded extra properties.
  // The raw encoding is never persisted or included in an error diagnostic.
  const input = JSON.stringify(value);
  if (input === undefined || Buffer.byteLength(input, "utf8") + 1 > MAX_LINE_BYTES) return null;
  const line = JSON.stringify({ version: 1, capture, startedAt, dropped, samples }) + "\n";
  return Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES ? line : null;
}

/** Main-only, lazy filesystem writer. The caller owns launch-flag gating. */
export function createScrollDiagnosticWriter(
  dataDir: string,
  options: { onError?: (error: unknown) => void; maxBytes?: number } = {},
): { write(payload: unknown): Promise<boolean>; flush(): Promise<void> } {
  const { onError, maxBytes = DEFAULT_MAX_BYTES } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("Scroll diagnostics maxBytes must be a positive safe integer");
  }
  const directory = join(dataDir, "logs");
  const file = join(directory, "scroll-diagnostics.jsonl");
  let tail: Promise<Failure | null> = Promise.resolve(null);
  let pending = 0;
  const admissions: number[] = [];
  let observedFailures = 0;

  return {
    write(payload: unknown): Promise<boolean> {
      const now = performance.now();
      while (admissions.length && admissions[0]! <= now - 1000) admissions.shift();
      if (pending >= 8 || admissions.length >= 12) return Promise.resolve(false);
      let line: string | null;
      try {
        line = sanitize(payload);
      } catch {
        // Malformed/non-JSON input is refused, not passed to an error logger.
        return Promise.resolve(false);
      }
      if (line === null) return Promise.resolve(false);
      const bytes = Buffer.byteLength(line, "utf8");
      if (bytes > maxBytes) return Promise.resolve(false);
      const serialized = line;
      admissions.push(now);
      pending++;

      const result = tail.then(async previousFailure => {
        let failure = previousFailure;
        let written = false;
        try {
          await mkdir(directory, { recursive: true });
          let size = 0;
          try {
            size = (await stat(file)).size;
          } catch (error) {
            if (!isRecord(error) || error.code !== "ENOENT") throw error;
          }
          if (size > 0 && size + bytes > maxBytes) {
            await rm(file + ".1", { force: true });
            await rename(file, file + ".1");
          }
          await appendFile(file, serialized, "utf8");
          written = true;
        } catch (error) {
          let diagnostic = error;
          try {
            onError?.(error);
          } catch (observerError) {
            diagnostic = new AggregateError([error, observerError], "Scroll diagnostics error observer failed");
          }
          // A bounded failure snapshot survives successful writes until flush observes it.
          failure = { count: (previousFailure?.count ?? 0) + 1, error: diagnostic };
        } finally {
          pending--;
        }
        return { written, failure };
      });
      tail = result.then(outcome => outcome.failure);
      return result.then(outcome => outcome.written);
    },
    async flush(): Promise<void> {
      // Snapshot the queue: later admissions cannot indefinitely delay shutdown.
      const failure = await tail;
      if (failure && failure.count > observedFailures) {
        const count = failure.count - observedFailures;
        observedFailures = failure.count;
        throw new AggregateError([failure.error],
          `Scroll diagnostics failed ${count} batch(es) since the previous flush`);
      }
    },
  };
}
