import { useCallback, useState, useSyncExternalStore } from "react";
import { Trans, useTranslation } from "react-i18next";
import { IconPencil } from "../../../components/icons";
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

export function WriteProgress({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const progress = useAppStore(state => state.getWriteProgress());
  const subscribe = useCallback((notify: () => void) => progress.subscribe(sessionId, notify), [progress, sessionId]);
  const preview = useSyncExternalStore(subscribe, () => progress.getSnapshot(sessionId), () => undefined);
  if (!preview) return null;
  const { toolName, path, lines, messageId } = preview;
  return (
    <div className="write-progress" aria-live="off">
      <IconPencil size={14} aria-hidden />
      <span>{t(toolName === "Write" ? "chat.toolWriting" : "chat.toolEditing")}</span>
      {path ? <bdi className="write-progress-path" title={path}>{path.split(/[\\/]/).pop() || path}</bdi> : null}
      <span className="write-progress-total">
        <Trans i18nKey="chat.generatedLines" components={{ counter: <RollingCount key={`${messageId}:${toolName}:${path}`} lines={lines} /> }} />
      </span>
    </div>
  );
}
