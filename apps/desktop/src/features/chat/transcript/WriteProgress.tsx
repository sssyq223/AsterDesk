import { useCallback, useState, useSyncExternalStore } from "react";
import { Trans } from "react-i18next";
import { useAppStore } from "../../../stores/app-store";

/** Roll only the counter, never the path or the surrounding transcript. */
function RollingCount({ lines }: { lines: number }) {
  const [frame, setFrame] = useState<{ current: number; previous?: number }>({ current: lines });
  if (frame.current !== lines) {
    setFrame({ current: lines, previous: lines > frame.current ? frame.current : undefined });
  }
  return (
    <span className="write-progress-count">
      <span key={lines} className="write-progress-digit" data-previous={frame.previous}>{lines}</span>
    </span>
  );
}

export function WriteProgress({ sessionId, toolCallId }: { sessionId: string; toolCallId: string }) {
  const progress = useAppStore(state => state.getWriteProgress());
  const subscribe = useCallback((notify: () => void) => progress.subscribe(sessionId, notify, toolCallId),
    [progress, sessionId, toolCallId]);
  const preview = useSyncExternalStore(subscribe, () => progress.getSnapshot(sessionId, toolCallId), () => undefined);
  if (!preview) return null;
  return (
    <span className="write-progress-total" aria-live="off">
      <Trans i18nKey="chat.generatedLines" components={{ counter: <RollingCount key={preview.messageId} lines={preview.lines} /> }} />
    </span>
  );
}
