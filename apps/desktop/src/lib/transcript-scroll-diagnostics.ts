export type ScrollDiagnosticSource =
  | "mount" | "unmount" | "pane-visibility" | "capture-start"
  | "native-scroll" | "reader-input" | "resize" | "mutation" | "composer-layout"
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
};

const SAMPLE_LIMIT = 1000;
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
    read() { return { enabled, dropped, samples: samples.map(sample => ({ ...sample })) }; },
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
      if (samples.length === SAMPLE_LIMIT) { samples.shift(); dropped += 1; }
      samples.push(sample);
      for (const listener of recordListeners) listener({ ...sample });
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
