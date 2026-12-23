import type { ScrollDiagnosticRow, ScrollDiagnosticRowDiff } from "./transcript-scroll-rows";

export type ScrollDiagnosticSource =
  | "mount" | "unmount" | "pane-visibility" | "capture-start"
  | "detail-replace" | "native-scroll" | "reader-input" | "resize" | "mutation" | "composer-layout"
  | "automatic" | "activation" | "revisit" | "reveal-frame"
  | "follow" | "follow-frame" | "message-layout" | "resize-observer" | "mutation-observer";

export type ScrollDiagnosticState = {
  sessionId: string;
  visible: boolean;
  running: boolean;
  manual: boolean;
  pinned: boolean;
  reserve: boolean;
  runway: number;
  dockPending: boolean;
};

export type ScrollDiagnosticGeometry = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  contentHeight: number;
  paddingBottom: number;
  dockHeight: number;
  anchorTop: number | null;
  anchorDocumentTop: number | null;
  anchorSerial: number;
};

export type ScrollDiagnosticSample = ScrollDiagnosticState & Partial<ScrollDiagnosticGeometry> & {
  sequence: number;
  time: number;
  source: ScrollDiagnosticSource;
  stage: "event" | "before" | "after";
  rowDiff?: ScrollDiagnosticRowDiff;
};

const SAMPLE_LIMIT = 1000;
const ROW_NUMBERS = ["beforeIndex", "top", "height", "beforeTop", "beforeHeight", "blocks", "parts",
  "expanded", "collapsed", "text", "thinking", "tools"] as const;

/** Explicit allowlist, including nested data; callers and subscribers never share mutable rows. */
function copyRowDiff(diff: ScrollDiagnosticRowDiff): ScrollDiagnosticRowDiff | undefined {
  const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (!["detail-before", "detail-after", "layout"].includes(diff.phase) ||
      !count(diff.baseline) || !count(diff.total) || diff.total > 100000 || !count(diff.omitted)) return;
  const rows: ScrollDiagnosticRow[] = [];
  for (const row of diff.rows.slice(0, 40)) {
    if (!count(row.id) || row.id === 0 || !count(row.index) ||
        !["user", "assistant", "tool", "system", "other"].includes(row.kind) ||
        !["added", "removed", "changed", "unchanged"].includes(row.change)) continue;
    const copy: ScrollDiagnosticRow = { id: row.id, kind: row.kind, change: row.change, index: row.index };
    for (const key of ROW_NUMBERS) {
      const value = row[key];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (key !== "top" && key !== "beforeTop" && value < 0) continue;
      if (!["top", "beforeTop", "height", "beforeHeight"].includes(key) && !count(value)) continue;
      copy[key] = value;
    }
    rows.push(copy);
  }
  return { phase: diff.phase, baseline: diff.baseline, total: diff.total,
    omitted: diff.omitted + diff.rows.length - rows.length, rows };
}
function copySample(sample: ScrollDiagnosticSample): ScrollDiagnosticSample {
  return sample.rowDiff ? { ...sample, rowDiff: copyRowDiff(sample.rowDiff) } : { ...sample };
}
type Listener = () => void;

/** Bounded geometry store; launch-only persistence subscribes without owning scrolling. */
export function createTranscriptScrollDiagnostics() {
  let enabled = false;
  let sessions = new Set<string>();
  let samples: ScrollDiagnosticSample[] = [];
  let sequence = 0;
  let dropped = 0;
  const listeners = new Set<Listener>();
  const recordListeners = new Set<(sample: ScrollDiagnosticSample) => void>();
  const accepts = (sessionId: string) => enabled && (sessions.size === 0 || sessions.has(sessionId));
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    accepts,
    start(sessionIds: readonly string[] = []) {
      if (!Array.isArray(sessionIds) || sessionIds.length > 24 ||
          sessionIds.some(id => typeof id !== "string" || id.length === 0 || id.length > 128)) {
        throw new TypeError("Expected at most 24 non-empty session IDs (128 characters each)");
      }
      sessions = new Set(sessionIds);
      samples = [];
      sequence = 0;
      dropped = 0;
      enabled = true;
      notify();
    },
    stop() { enabled = false; notify(); },
    clear() { samples = []; dropped = 0; },
    read() { return { enabled, dropped, samples: samples.map(copySample) }; },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeRecords(listener: (sample: ScrollDiagnosticSample) => void) {
      recordListeners.add(listener);
      return () => { recordListeners.delete(listener); };
    },
    record(
      source: ScrollDiagnosticSource,
      stage: ScrollDiagnosticSample["stage"],
      state: ScrollDiagnosticState,
      measure: () => ScrollDiagnosticGeometry | null,
      rowDiff?: ScrollDiagnosticRowDiff,
    ) {
      if (!accepts(state.sessionId)) return;
      // Never force layout of a content-visibility:hidden pane.
      const geometry = state.visible ? measure() : null;
      const sample: ScrollDiagnosticSample = {
        sequence: ++sequence, time: performance.now(), source, stage,
        sessionId: state.sessionId, visible: state.visible, running: state.running,
        manual: state.manual, pinned: state.pinned, reserve: state.reserve,
        runway: state.runway, dockPending: state.dockPending,
      };
      if (geometry) {
        sample.scrollTop = geometry.scrollTop;
        sample.scrollHeight = geometry.scrollHeight;
        sample.clientHeight = geometry.clientHeight;
        sample.contentHeight = geometry.contentHeight;
        sample.paddingBottom = geometry.paddingBottom;
        sample.dockHeight = geometry.dockHeight;
        sample.anchorTop = geometry.anchorTop;
        sample.anchorDocumentTop = geometry.anchorDocumentTop;
        sample.anchorSerial = geometry.anchorSerial;
      }
      if (state.visible && rowDiff) sample.rowDiff = copyRowDiff(rowDiff);
      if (samples.length === SAMPLE_LIMIT) { samples.shift(); dropped += 1; }
      samples.push(sample);
      for (const listener of recordListeners) listener(copySample(sample));
      return sample.sequence;
    },
  };
}

export const transcriptScrollDiagnostics = createTranscriptScrollDiagnostics();
export type TranscriptScrollDiagnosticsControl = Pick<typeof transcriptScrollDiagnostics, "start" | "stop" | "clear" | "read">;

declare global {
  interface Window {
    asterdeskTranscriptScroll?: TranscriptScrollDiagnosticsControl;
  }
}

/** Renderer-only debug control; it exposes no host or filesystem capability. */
export function installTranscriptScrollDiagnosticsControl(): void {
  if (typeof window === "undefined" || window.asterdeskTranscriptScroll) return;
  const { start, stop, clear, read } = transcriptScrollDiagnostics;
  window.asterdeskTranscriptScroll = Object.freeze({ start, stop, clear, read });
}
