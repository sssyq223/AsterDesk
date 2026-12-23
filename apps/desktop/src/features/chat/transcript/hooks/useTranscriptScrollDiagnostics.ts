import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import {
  installTranscriptScrollDiagnosticsControl,
  type ScrollDiagnosticSource,
} from "../../../../lib/transcript-scroll-diagnostics";
import { createTranscriptScrollRecorder } from "../../../../lib/transcript-scroll-recorder";
import { installTranscriptScrollPersistence } from "../../../../lib/transcript-scroll-persistence";

type Options = {
  sessionId: string | undefined;
  visible: boolean;
  running: boolean;
  scroller: RefObject<HTMLElement | null>;
  content: RefObject<HTMLElement | null>;
  manual: RefObject<boolean>;
  pinned: RefObject<boolean>;
  reserve: RefObject<boolean>;
  runway: RefObject<number>;
  dockPending: RefObject<string | null>;
};

/** Separate diagnostic lifecycle; it never owns scrolling or transcript state. */
export function useTranscriptScrollDiagnostics(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const recorder = useRef<ReturnType<typeof createTranscriptScrollRecorder> | null>(null);
  useLayoutEffect(() => {
    installTranscriptScrollDiagnosticsControl();
    installTranscriptScrollPersistence();
    const { scroller, content } = latest.current;
    if (!scroller.current || !content.current) return;
    const instance = createTranscriptScrollRecorder(scroller.current, content.current, () => {
      const current = latest.current;
      return {
        sessionId: current.sessionId ?? "", visible: current.visible, running: current.running,
        manual: current.manual.current, pinned: current.pinned.current,
        reserve: current.reserve.current, runway: current.runway.current,
        dockPending: current.dockPending.current !== null,
      };
    });
    recorder.current = instance;
    instance.connect();
    return () => { instance.dispose(); recorder.current = null; };
  }, [options.sessionId, options.visible]);
  return useCallback((source: ScrollDiagnosticSource, action: () => void) => {
    if (recorder.current) recorder.current.around(source, action);
    else action();
  }, []);
}
